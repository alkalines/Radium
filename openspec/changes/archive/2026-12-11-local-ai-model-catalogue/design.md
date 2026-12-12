# Design

## Context

See `proposal.md` for motivation. Facts this builds on: Hipfire's CLI enumerates its pullable registry with `hipfire list -r` (JSON with `-j`: top-level `models` for installed files plus a `registry` array of `{tag, name, size_bytes, quant, downloaded}`; text mode prints `tag size desc [downloaded]` lines under "Available models:"). The Radium Hipfire adapter already shells `list -j` for installed models via the host binary or `docker exec` in the Radium container, and its test fixtures already carry the (currently ignored) `registry` array. Tags resolve through Hipfire's dynamic registry (bundled, 24h cache, or refreshed), so reading the machine's own CLI is the only catalogue source that cannot drift from what `hipfire pull` accepts there. Worker snapshots already carry presets the same way, and every report list is bounded at the contracts and Worker-report layers.

## Goals / Non-Goals

**Goals:**

- Catalogue-first pull pop-up: known things (presets, Hipfire registry) browsable and searchable; the paste-a-reference path one accordion away.
- Catalogue data read live from the Worker's Hipfire, bounded end to end, best-effort per engine.

**Non-Goals:**

- No hardcoded Hipfire registry copy in Radium; no other backend's remote catalogue.
- No interactive pull options (PLE rows, sidecar toggles, force) — registry defaults only.

## Decisions

- **Catalogue is an optional adapter operation, Hipfire-only today.** `EngineAdapter.catalogue?(signal)` returns `CatalogueEntry[]` (`engine`, `tag`, `name?`, `sizeBytes?`, `quantVariant?`, `downloaded?`, `description?`, `minVramBytes?`); the manager's snapshot collects it from adapters that implement it, best-effort (a throwing or absent catalogue contributes nothing), capped at the wire bound. Rejected: deriving the catalogue in the web app from a hardcoded tag list (drifts, and lies about what a given Worker's Hipfire accepts), and rejected: folding catalogue entries into `models` with a fake state (they are not installed models; the snapshot's preset list is the precedent for pull options that are not models yet).
- **The Hipfire adapter parses `list -r -j` first, text second.** Transport mirrors the existing store listing exactly (host binary, else `docker exec` when the Radium container exists; no profile, as in `listFromCli`). JSON entries read defensively (`tag`, `name`/`file`, `size_bytes`/`sizeBytes`, `quant`, `downloaded`); when the payload carries no registry array (older binaries), text lines from `list -r` are parsed (`tag`, GB size, trailing `[downloaded]`). Entries whose tag or file names a draft sidecar (`draft`/`dflash`) are dropped: the registry pulls those beside their base model, and offering them standalone would promise a servable model Hipfire does not sell that way. The adapter caps its result at the same bound the wire enforces, so an oversized registry truncates in registry order rather than failing the report.
- **The wire bound is 128 entries per report.** Hipfire's current registry is ~94 entries including drafts; 128 leaves headroom for growth without letting a report balloon. The Worker report layer truncates and validates per entry like every other list (`boundedEntries`), so one malformed entry never sinks the report.
- **The pop-up's source choice becomes catalogue-vs-custom.** `sourceChoice: "catalogue" | "custom"`; catalogue selection is a preset id or a Hipfire tag (selecting one clears the other). The Accordion is controlled by the same state: open iff custom is chosen, and opening it chooses custom. Catalogue pulls skip variant/context/preflight exactly like preset pulls do (a registry tag resolves to an engine-tag with no format evidence, so a verdict would only mislabel it unsupported); the Review step names the backend and, for Hipfire entries, the reported size. The catalogue previews against the first selected Worker, like resolution and presets today; `downloaded` therefore means "pulled on the preview Worker" and is labelled as reported there.
- **Search is a pure helper over the rendered rows.** `catalogueMatchesQuery(query, texts)` lowercases both sides and requires every query term to appear in some text (tag, file, quant, preset label/description/image); empty query matches all. Filtering presets and Hipfire entries through one predicate keeps the two groups' behavior identical.

## Risks / Trade-offs

- [An older Hipfire binary's `list -r -j` shape differs] → Defensive field reading plus the text fallback; worst case the catalogue group is empty and the honest empty state points at the custom accordion, which still accepts the tag by hand.
- [Draft filtering heuristic misses a sidecar spelling] → Worst case a draft tag appears as a catalogue entry; pulling it does what Hipfire itself does with that tag, and no other backend is affected.
- [Reports grow by up to 128 small entries] → Bounded and only from Workers whose Hipfire answers; snapshots already shell the CLI per report for the installed list.
- [Catalogue previewed from one Worker but pulled to many] → Same documented preview semantics as resolution (first selected Worker); a Worker without Hipfire will receipt the pull failed honestly, and Review names per-Worker verdicts for custom pulls as before.

## Migration Plan

No schema migration (the stored report gains one optional JSON list). Older web clients ignore the new field; older Workers simply report no catalogue and the pop-up shows presets plus the accordion. Rollback is reverting the adapter method, the report field, and the dialog section independently.
