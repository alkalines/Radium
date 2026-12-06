# observability

The sink layer, extracted from `packages/server` by the `extract-observability-package` change: owner-only Gateway telemetry (capture, ingest, privacy-filtered reads, retention/GC, OTLP/webhook export), inbox notifications with sealed content and Web Push delivery, and the owner-only usage Activity reads. It is used as `observability/...`; it depends on `platform`, `contracts`, the chatroom package's access API (privacy filtering), downward gateway reads/types (capture port shapes, failure text, credentials, completion rows), and the agent-runtime package's usage tables/models for Activity aggregation — never on `packages/server`. Everything else emits into it through ports, so it extracts last and leaves by changing adapters, not callers: the host composition root (`packages/server/src/http/services.ts`) wires `createObservability`'s capture/notify sinks into the gateway, chatroom and platform-context ports, and registers its job-handler factories in `jobs/handlers.ts`.

## Exports

- `.` (`src/index.ts`) — the mount surface: `createObservability(deps)` (the bound capture factory and notify sinks), `telemetryRouter` (browser `telemetry.*`), `notificationsRouter` (browser `notifications.*`), `usageActivityProcedures` (spread into the host's `usage.*` assembly), and the job-handler factories/constants (`telemetry:gc`, `telemetry:deliver`, `notifications:push`, `notifications:announce`) the host registers.
- `./deps` — `ObservabilityDeps`/`ObservabilityService` and `createObservability`: the server capture sink (ingest transaction incl. lock, retries and export enqueue), the capsule sealer, and the workspace hasher behind `createCapture({ sink, hasher, seal? })`.
- `./telemetry/*`, `./notifications/*`, `./usage/*` — deep modules (capture-with-sink core and its server adapters, reads/retention/export/GC, notify/push/sealing; Activity reads).
- `./db/schema` — this package's Drizzle fragments (`telemetry*`, `notifications`, `push_subscriptions`). The host aggregates them with the platform fragments (`packages/server/src/db/schema/index.ts`) for the one migration history.

## Boundaries

- Three layers kept distinct: the pure core (`telemetry/canonical.ts`, `decompose.ts`, `hash.ts`, `otlp.ts` — exported for embedders), the capture-with-sink core (`telemetry/capture.ts`: `createCapture({ sink, hasher, seal? })`, accumulation and preparation only), and the server app (`ingest`/`reads`/`retention`/`export`/`gc`, behind the sink and job-handler factories).
- Sealing via the injected sealer: no owner key (or no sealer wired) means fingerprints only, exactly as before extraction; the capsule/AAD logic lives in the server adapter (`telemetry/capsule-sealer.ts`).
- Notifications are the implementation behind the chatroom/gateway `NotifyPort`s and the platform context's `notifyBestEffort`: synchronous best-effort at producers (savepoint semantics preserved through the port), push delivery async via the outbox as before. No producer imports this package.
- Usage tables stay split by owner: Gateway-owned completion usage in the gateway package, ACP usage in agent-runtime; the Activity reads here only read them (plus the chatroom privacy filter), never record into them.

Every `src/<domain>/` folder has its own `README.md` map, carried over from the server and updated for the package boundary.

## Checks

`bun run --cwd packages/observability typecheck` and `bun run --cwd packages/observability test` (the pure unit suites that moved with the code: `telemetry/decompose.test.ts`, `telemetry/otlp.test.ts`). The host-composition integration suites — `telemetry/capture.test.ts`, `reads.test.ts`, `retention.test.ts`, `notifications.test.ts`, `usage/activity.test.ts`, `usage/usage.test.ts` — stay in `packages/server/src/<domain>/` as test-only folders and run with the server suites against the composed server.
