# local-ai

Worker integration for machine-local inference engines: the host claims owner-signed local-AI management commands from its machine queue, verifies each one before any engine action, runs it through the standalone `local-ai` package (`LocalAiManager`), and sends bounded observed-state reports back. It owns no inference and opens no listener — engine child processes are owned by the manager and stop on shutdown, exactly as the ACP host owns agent processes.

## Start here

- **Entry:** `host.ts` (`LocalAiHost` — connect/recover, per-engine serialization, command mapping, reports, shutdown), wired in `../cli/start.ts` after the trust anchor and ACP host.
- **Boundary:** `transport.ts` (`LocalAiTransport` + `serverLocalAiTransport` over `worker.localAi.*`; commands follow the `local-ai`/`sync` notices plus a 30s poll, cloned from the ACP follow pattern).
- **Verification:** `signed.ts` (`verifyLocalAiCommand` via `WorkerTrust`: owner signature over `localAiCommandStatement`, sealed envelope under the `local_ai_commands` AAD, contracts schema, 15-minute freshness, persisted one-shot replay guard).
- **Reports:** `report.ts` (`buildLocalAiReport` — snapshot → contracts `LocalAiReport`, per-entry parse with invalid entries dropped, every array truncated to its contracts cap; still-unparseable reports return `null` and are dropped, never fatal).
- **Machine-local config:** `config.ts` (`LocalAiConfig` — profiles, custom-image declarations, and per-engine store roots in `local-ai-config.json`, atomic `0600` writes; declarations also merged into `custom-images.json`, which the custom adapter re-reads).

## How it behaves

- Startup calls `transport.recover()` exactly once, before following commands: commands claimed by a previous process are failed server-side and never auto-resumed. Reports go out on connect, on refresh/command changes, every 30s, and throttled (≥2s) during long operations; delivery of reports and finishes reuses `AcpLifecycle` from `../acp/lifecycle.ts` for delivery-only retry (`acpPermanent` treats a tRPC 4xx refusal as final, which is acceptable because re-sending a receipt must never re-execute an engine operation). A signed `refresh` command takes no engine action: the terminal report built right after it re-detects engines and re-lists models/hardware, so the owner can force a fresh scan on demand (Settings → Local AI → Refresh) and the `done` receipt follows that report.
- Claims execute serialized per engine string (pulls for different engines may overlap); `resolve`/`preflight` serialize on the `worker` key. `setAvailable(false)` gates new claims and pauses delivery; in-flight operations keep running and their finish queues.
- A trust throw during verification after a claim finishes `LOCAL_AI_FAILED`: the payload was single-claim consumed and erased server-side, so an honest failure replaces an impossible retry. Definitive refusals (bad signature, non-owner signer, malformed envelope) finish with their fixed `LOCAL_AI_*` code and take no engine action.
- `preflight` adapts to the real manager signature: the reference is resolved first and the chosen variant selected (`selectVariant`), then `manager.preflight({ resolution, variant, … })` runs; a named-but-missing variant selects none rather than substituting. `resolve`/`preflight` results return only as bounded reported state.
- `retune` saves the profile machine-locally (re-validated, including the non-loopback-bind rule) and pushes the rebuilt residency desire to the manager; it applies at the next (re)start. `configure` saves a custom-image declaration and/or an engine store root for future pulls. `relocate` takes its `fromRoot` from the engine's currently reported root (configured root as fallback) and reports unsupported when the engine exposes none. `install` runs the manager's install with the stored profile's image where set and, when the sealed payload carries a sudo password, a one-command privileged runner (`sudo -S`, password on stdin only — never argv, logs, reports, or stored config; the closure dies with the command). Pulls also persist per-model estimate facts (trained maximum, KV evidence, variant size) into `local-ai-config.json` via the manager's facts seam, merged back into every report so footprint estimates survive restarts; the startup wiring in `../cli/start.ts` feeds the manager the shared machine-metrics GPU/memory collectors as its hardware snapshot.
- Residency: before `load`/`start` (whose manager path reconciles internally) the host calls `manager.setResidencyDesired(config.residencyDesired())` when stored profiles carry residency policies or budgets.
- `close()` unsubscribes, aborts in-flight operations, flushes delivery bounded (~2s), closes the manager (stopping owned engine children), and is idempotent. The host is constructed in `../cli/start.ts` inside a non-fatal guard: detection/report failures log and the Worker still serves tasks and ACP.

## Allowed upstream imports

- **Allowed:** `local-ai` (manager types and `LocalAiError`/`localAiErrorCode`/`selectVariant`), `contracts/local-ai/*`, `radium-crypto`, `../acp/lifecycle.ts` + `../acp/transport.ts` (types), `../e2ee/trust.ts`, `../auth/private-files.ts`, `../client.ts`, `../control.ts`, `../protocol.ts`. No server code executes here; privileged engine work stays in this Worker process.

## Spec

- [Local AI delta](../../../../openspec/changes/local-ai-engines/specs/local-ai/spec.md) and [Worker Backend delta](../../../../openspec/changes/local-ai-engines/specs/worker-backend/spec.md).

## Tests

- **Primary:** `host.test.ts` (forged/member/replayed/expired claims, happy pull with progress reports, recover-before-read, config save through retune/configure), `signed.test.ts` (verification refusals), `report.test.ts` (translation and bounding).

## Start here, not there

- Start in `host.ts` for claim/execute/report questions and in `signed.ts` for anything about refusing a command; do not start in `../acp/host.ts` unless the question is about the shared lifecycle/follow patterns this folder mirrors. Revocation refuses at the server on the next machine call, so a revoked Worker neither claims nor reports.
