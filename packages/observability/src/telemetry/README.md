# telemetry

Owner-only Gateway request capture: canonicalization/fingerprinting, deduplicated blob/node/request storage, privacy-filtered reads, retention/GC, and OTLP/webhook export. Capture is operational telemetry — owner audit support is not permission to bypass chat privacy, and other users' private chats are filtered from reads.

## Start here

- **Entry routers:** `router.ts` (reads) and `destinations-router.ts` (export destinations).
- **Services:** `capture.ts` (`createCapture` — the sink-port core called from Gateway completions; the generalized capture hook is protocol-tagged — Chat Completions bodies decompose into message nodes via `outputChunk`/`outputResponse` as before, while Messages/Responses/Interactions arrive via `outputPayload` and store the whole request/response as opaque params/output blobs with no message decomposition; `capsule-sealer.ts` and `server-sink.ts` are the server adapters behind its ports), `ingest.ts`, `reads.ts`, `export.ts`, `gc.ts` (retention GC job), `retention.ts`, and the pure core `canonical.ts`, `decompose.ts`, `hash.ts`, `otlp.ts`.

## Allowed upstream imports

- **Allowed (sink tier 5 → tiers 0–5):** `gateway` (capture port types, routing failure text, OpenAI wire types), `chatroom/chats/access` (privacy filtering), `platform/workspaces`, `platform/secrets`, `platform/db`, `platform/ports`, `platform/trpc`, `platform/live`, `platform/jobs`; never `packages/server` — the host binds the sink, sealer and job handlers (`createObservability` in `../deps.ts`, registrations in the host's `jobs/handlers.ts`). As a sink it may read from providers, but providers must not import it back: chatroom enqueues `telemetry:gc` as a jobs-outbox event (producer registration in `chatroom/chats/deletion.ts`), and Gateway capture arrives through its capture port.

## Spec

- [Telemetry spec](../../../../openspec/specs/telemetry/spec.md).

## Tests

- **Primary:** `capture.test.ts` (stays with the server suites in `packages/server/src/telemetry/` as a host-composition test); **also:** `reads.test.ts`, `retention.test.ts` (server suites), `capture-payload.test.ts`, `decompose.test.ts`, `otlp.test.ts` (pure unit suites, moved with the code).

## Start here, not there

- Start in `capture.ts` for "was this recorded" and `reads.ts` for "who can see this"; do not start in `export.ts`/`otlp.ts` unless the task is delivery to a destination.
- Do not weaken the private-chat filter in reads; ownership never grants access to other users' private transcripts.
