# telemetry

Owner-only Gateway request capture: canonicalization/fingerprinting, deduplicated blob/node/request storage, privacy-filtered reads, retention/GC, and OTLP/webhook export. Capture is operational telemetry — owner audit support is not permission to bypass chat privacy, and other users' private chats are filtered from reads.

## Start here

- **Entry routers:** `router.ts` (reads) and `destinations-router.ts` (export destinations).
- **Services:** `capture.ts` (`TelemetryCapture`, called from Gateway completions), `ingest.ts`, `reads.ts`, `export.ts`, `gc.ts` (retention GC job), `retention.ts`, `canonical.ts`, `decompose.ts`, `hash.ts`, `otlp.ts`.

## Allowed upstream imports

- **Allowed (sink tier 5 → tiers 0–5):** `gateway`, `chats/access` (privacy filtering), `workspaces`, `secrets`, `db`, `ports`, `trpc`, `live`, `jobs`; `export.ts` also uses `http/services` (`getServices`) at runtime. As a sink it may read from providers, but providers must not import it back except the one allowlisted edge in `gateway/completions.ts` (removed by the extract-gateway/extract-observability changes).

## Spec

- [Telemetry spec](../../../../openspec/specs/telemetry/spec.md).

## Tests

- **Primary:** `capture.test.ts`; **also:** `reads.test.ts`, `retention.test.ts`, `decompose.test.ts`, `otlp.test.ts`.

## Start here, not there

- Start in `capture.ts` for "was this recorded" and `reads.ts` for "who can see this"; do not start in `export.ts`/`otlp.ts` unless the task is delivery to a destination.
- Do not weaken the private-chat filter in reads; ownership never grants access to other users' private transcripts.
