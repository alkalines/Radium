# Tasks

## 1. Machine-side catalogue (packages/local-ai)

- [x] 1.1 Add `CatalogueEntry` and the optional `EngineAdapter.catalogue()` operation to `src/types.ts`, carry `catalogue` in `LocalAiSnapshot`, and collect it best-effort per engine (capped) in `LocalAiManager.snapshot`; verify with manager tests: an adapter with a catalogue appears in the snapshot, a throwing catalogue contributes entries to no one and breaks nothing.
- [x] 1.2 Implement Hipfire `catalogue()` in `src/engines/hipfire.ts` over `list -r -j` (host binary or `docker exec`, mirroring the store listing), with defensive field reading, a text-mode fallback for payloads without a registry array, draft-tag filtering, and the wire cap; verify with adapter tests covering JSON entries (sizes, quant, downloaded flags), the text fallback, draft exclusion, no-binary/no-container emptiness, and the Docker-exec path.

## 2. Wire and report mapping (contracts + worker)

- [x] 2.1 Add the bounded catalogue entry schema (`LOCAL_AI_MAX_CATALOGUE`, entry fields mirroring `CatalogueEntry`) and the optional `catalogue` list on `localAiReportSchema` in `packages/contracts/src/local-ai/contract.ts`.
- [x] 2.2 Map snapshot catalogue entries into the report in `packages/worker/src/local-ai/report.ts` through `boundedEntries` at the wire cap; verify with a report test in `packages/worker/src/local-ai/report.test.ts` asserting entries ride along bounded (oversized lists truncate, malformed entries drop without sinking the report).

## 3. Pull pop-up catalogue and accordion (apps/web)

- [x] 3.1 Add the catalogue search predicate (`catalogueMatchesQuery`) to `local-ai-preflight.ts` with unit tests (empty query, case-insensitive multi-term match across tag/file/quant texts).
- [x] 3.2 Rework step 0 of `local-ai-pull-dialog.tsx`: a "Catalogue" section (search input, preset rows, Hipfire registry rows from the preview Worker's report with size/quant/pulled marking, honest empty state) above a controlled Accordion "Custom model" holding the existing reference input and resolution states; verify with `bun run --cwd apps/web vite:build` and a manual read of the empty/filtered states.
- [x] 3.3 Carry a Hipfire catalogue selection through Configure (summary, no variant/context), Review (backend named, no preflight verdicts), and the pull queue (`engine: "hipfire"`, `reference: tag` per selected Worker, partial-failure counting unchanged); verify with the web build and tests.

## 4. Verification

- [x] 4.1 Run the focused suites (`bun run --cwd packages/local-ai test`, `bun run --cwd packages/worker test src/local-ai/report.test.ts`, `bun run --cwd apps/web test`) and the package typechecks, stating plainly that no real Hipfire registry read ran (owner-hardware check).
- [x] 4.2 Run root lint and format checks on the touched paths and `openspec validate --all --strict`; fix every finding the change introduced.

## Workflow follow-up

- Archive the change (`openspec archive`) once the implementation is reviewed, merging the delta spec into `openspec/specs/local-ai/spec.md`.
