# Proposal: Pull-dialog backend support and Worker presence refresh

## Why

The model-pull pop-up lets the owner pick a backend and a variant independently, then discovers at Review whether the combination can work — and even then the preflight verdict is engine-agnostic, so a GGUF file paired with Hipfire (which never converts GGUF/safetensors weights and only pulls from its own registry of MQ/HFQ builds) reads as fitting while the queued pull is refused by the Worker. Separately, a Worker that goes offline past its 60s presence window and comes back still reads offline in the web UI until a manual reload, because the 15s presence clock can age a stale `lastSeenAt` out but nothing ever fetches a fresh one.

## What Changes

- The pull pop-up names, for the resolved variant being pulled, which backends on the preview Worker can serve its format and which cannot, derived from the format lists the Worker already reports per engine — shown on the variant rows, on the backend choices, and as an explanation when the chosen backend cannot serve the chosen variant (Hipfire included: it pulls only its own registry models, never a converted GGUF).
- A backend the report proves cannot serve the chosen variant's format blocks continuing and blocks the pull with that reason named, instead of offering a "Pull anyway" confirmation against a doomed pull; unknown formats and unknown format lists never block (the Worker's own refusal still stands as the backstop).
- The pull's default backend prefers an available backend that can serve the resolved format over the previous fixed preference.
- A Worker returning from offline (its first presence report after the presence key expired) announces a `workers.list` invalidation to the workspace owner through the live invalidation feed, so open tabs refetch presence at once instead of waiting for a reload.
- Every web surface reading `workers.list` refetches it on the Worker heartbeat cadence, so a lost announcement still heals within one heartbeat interval and presence never depends on a reload.

## Out of Scope

- A curated Hipfire model catalogue picker: Hipfire's registry contents live in its own CLI, and no adapter surface enumerates them; the pop-up states Hipfire's registry-only path in words instead of inventing a list, and Hipfire registry names remain engine-tag references the owner pastes.
- Any change to engine adapters, format conversion, resolution, or the Worker's pull-time format refusal, which already exist and stay the authority.
- Presence going offline faster than the 60s window, and any use of presence for authorization (it stays advisory display state).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-ai`: the pull pop-up must name per-backend format support for the chosen variant and refuse a proven-incompatible backend/variant pairing before anything queues.
- `worker-backend`: a Worker's return from offline must refresh the owner's presence views without a reload.

## Impact

Owner packages: `apps/web` (pull dialog and worker-list consumers), `packages/agent-runtime` (`workers/presence.ts` transition detection and the `worker.reportPresence` announcement in `workers/router.ts`), and `packages/contracts` (the shared heartbeat cadence the web poll reuses). No wire schema changes: engine reports already carry per-engine `formats`, preflights already carry `servingEngines`, and the invalidation feed already carries `workers.list` keys. Verification: pure-helper tests in `apps/web` for the support/default/blocking logic, and a server integration test asserting the transition announcement fires once per return and not on steady-state heartbeats; real Worker/GPU hardware remains an owner check as before.
