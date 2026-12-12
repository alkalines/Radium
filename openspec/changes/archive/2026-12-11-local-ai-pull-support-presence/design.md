# Design

## Context

See `proposal.md` for motivation. The facts this design builds on: engine reports already carry each engine's servable `formats` (filled from the adapters' capability matrices in `LocalAiManager.detectAll`), preflight verdicts already carry `servingEngines` per format, and `LocalAiManager.pull` already refuses a resolved format the target backend's matrix does not serve before any download — Hipfire's matrix is `["hipfire"]`, so a hub GGUF pull to Hipfire is refused Worker-side today, but only after the owner queues it. The pull pop-up (`apps/web/src/components/chatroom/local-ai-pull-dialog.tsx`) chooses backend and variant independently and never cross-checks them; its Review verdicts are engine-agnostic, and `unsupported_format` currently routes into the same "Pull anyway" confirmation as survivable insufficiencies. Presence is a Valkey key refreshed by `reportPresence` every 20s with a 60s TTL; web presence views combine a 15s clock with `workers.list` data that no surface refetches and no invalidation announces on return (revoke and key changes do announce `workers.list`; heartbeats never do).

## Goals / Non-Goals

**Goals:**

- Name per-backend format support in the pull pop-up from data already on the wire, and stop a proven-incompatible pairing before queueing.
- Make a returning Worker show online in open tabs promptly, without a polling storm on steady-state heartbeats.

**Non-Goals:**

- No new wire fields, ports, jobs, topics, or tables; no adapter or resolver changes.
- No Hipfire catalogue enumeration (see proposal Out of Scope).

## Decisions

- **Support verdicts are pure functions over the preview Worker's engine reports, in `local-ai-preflight.ts`.** A backend serves a format when its reported `formats` include it; it provably cannot when the format is known, the list is reported and non-empty, and the format is absent; otherwise the verdict is unknown and nothing blocks. The same tri-state drives the variant rows ("Serves GGUF: …"), the backend-choice suffixes, the Configure-step block, and the pull block, so the four surfaces cannot disagree. Review adds the per-Worker cross-check: a verdict whose non-empty `servingEngines` excludes the chosen backend blocks that Worker's pull even if the preview Worker's report was stale or format-less. Rejected: asking the Worker a new per-engine preflight — the verdict already carries the serving list, and the manager's pull-time refusal remains the backstop for anything the UI could not prove.
- **`unsupported_format` leaves the "Pull anyway" set.** `preflightNeedsPullAnyway` keeps memory, disk, and engine-missing insufficiencies (a pull may still proceed or the engine may be installed) but drops `unsupported_format`: no confirmation makes Hipfire serve GGUF bytes, so offering one is a false affordance. The chosen-backend block above covers the pairing case; a format no backend serves is already named by the variant rows.
- **The default backend is format-aware.** `defaultPullEngine` prefers, in order: an available backend serving the known format (keeping the previous Docker Model Runner preference among serving backends), then the previous fallback chain. An explicit owner choice is never overridden — the block, not a silent switch, handles a wrong explicit pairing.
- **Hipfire copy is written as its registry limitation, generically for any non-serving backend.** When the chosen backend provably cannot serve the variant, the hint names the backend, the format, and the serving alternatives; for Hipfire it adds that it pulls only from its own registry and never converts GGUF/safetensors weights. No curated list is fabricated because no adapter surface enumerates Hipfire's registry.
- **Presence return is announced on the offline→online transition only.** `reportPresence` reads the presence key before writing and reports whether it was absent; the `worker.reportPresence` procedure then invalidates `["workers", "list"]` for the workspace owner (the only reader of that owner-only procedure) through the existing per-user feed. Steady-state beats announce nothing, so there is no per-20s refetch storm. The announcement is best-effort: it runs after the presence write, and its failure must not fail the heartbeat (presence stays advisory), so its errors are swallowed where the procedure ignores the outcome. Rejected: announcing on every heartbeat like machine metrics — metrics reports are owner-asked snapshots, whereas presence beats are unconditional and frequent.
- **Web worker-list queries poll on the heartbeat cadence.** Every `workers.list` consumer already mounts under the 15s presence clock's assumptions; adding `refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS` (20s, the shared contract constant) makes the poll the safety net under the transition announcement — a lost announcement (hidden tab past feed retention, crash between presence write and append) heals within one beat, matching the feed's documented best-effort delivery. The poll is cheap (one owner-only list query) next to the Local AI panel's existing 15s state poll.

## Risks / Trade-offs

- [A stale preview report mislabels support] → Verdicts recompute from the 3s-polling report while the dialog is open, unknown never blocks, and the Worker's pull-time refusal still stands behind every UI verdict.
- [Transition detection races two concurrent heartbeats] → Both may announce once; the duplicate invalidation is harmless (one extra refetch), detected before the write with no lock added.
- [Polling every worker-list surface adds steady traffic] → One small query per tab per 20s, paused while hidden by React Query's default; accepted as the price of healing lost announcements.
- [Blocking on `servingEngines` excludes custom-image] → Correct for reference pulls: the custom adapter's pull is unsupported by declaration, so a reference pull to it can never succeed; preset pulls take the separate preset path and are unaffected.

## Migration Plan

No schema or wire migration. Older Workers without `formats` in their reports degrade to today's behavior (unknown verdicts, no blocks) and gain the labels once updated; the server transition announcement is safe against older web clients (an invalidation key they already honor). Rollback is reverting the web helpers/dialog wiring and the presence announcement; presence keys and reports are unchanged.
