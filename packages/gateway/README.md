# gateway

The model-routing boundary, extracted from `packages/server` by the `extract-gateway-package` change: workspace providers, credentials, API keys, the model catalogue, routing/selection state, per-credential usage limits with polling, ChatGPT subscription login, and the multi-protocol HTTP surfaces (OpenAI Chat Completions/Responses, Anthropic Messages, Gemini Interactions). This package is used as `gateway/...`; it depends only on `platform`, `contracts`, and AI SDK provider packages — never on `packages/server`, telemetry, or notifications. The host composition root (`packages/server/src/http/services.ts`) wires those sinks in as ports.

## Exports

- `.` (`src/index.ts`) — `createGateway(deps)`, the service factory the host calls once per process: bound multi-protocol/subscription Hono routes, `createCompletion`, `createInternalModel`, `runLimitsPoll`, and the routable-set reads through the store seam.
- `./deps` — `GatewayDeps`, `GatewayConfig`, `gatewayConfig`, `createGatewayDeps`, `GatewayStore`/`createDrizzleGatewayStore`, and the `capture`/`notify` port types.
- `./gateway/router` — the tRPC fragment mounted as `gateway.*` (limits nest under `gateway.limits`); `./gateway/http` — `createGatewayRoutes(resolveDeps)`; `./subscriptions/routes` — `createSubscriptionRoutes(resolveDeps)`.
- `./gateway/*`, `./limits/*`, `./subscriptions/*` — deep modules (services, routers, routing state, OpenAI translation, limit adapters, subscription flows), with root aliases (`./routable`, `./completions`, `./pipeline`, `./internal-model`, `./credentials`, `./keys`, `./usage`, `./routing/*`, `./openai/*`, `./anthropic/*`, `./responses/*`, `./interactions/*`) for the host consumers that import one service directly.
- `./db/schema` — this package's Drizzle fragments (`gw_*` tables keep their monolith names). The host aggregates them with the platform fragments (`packages/server/src/db/schema/index.ts`) for the one migration history.

## Boundaries

- Deps are explicit values, created by `createGatewayDeps` from a database handle plus ports and config: `store` (the Drizzle `GatewayStore` adapter), `kv`, `secrets`, optional `auth`/`workspaceAccess` for the subscription routes, `config` (`authSecret`, `subscriptionSecret`, `siteUrl` — hash secrets arrive as values, never as `ServerEnv`), and the optional `capture`/`notify` ports. Absent `capture` means no capture; absent `notify` records limit events without notifying.
- Capture is a port: `completions.ts` calls the injected `capture(start)` factory and never imports telemetry. Usage recording for completions stays in this package (`gateway/usage.ts`, through the store seam); activity reads move to observability in its own change.
- Notifications are a port: limit events call the injected `notify` (threaded through `limits/store.ts` and `limits/poll.ts`); the tRPC limits router receives it from the platform context's `notifyBestEffort` port, which the host wires to its notifications domain. This package never imports telemetry or notifications code.
- Routers are thin tRPC adapters over services (`providers-router`/`providers`, `credentials-router`/`credentials`, `keys-router`/`keys`, `models-router`/`routable`, `routing-router`/`routing/state`, `limits/router`/`limits/store`), built on the platform tRPC instance and reading the per-request database, auth and notify port from the platform context — the same pattern as the platform routers, so the host's root router stays a static assembly.
- One schema exception: the `api_keys` table stays in the platform fragment `platform/db/schema/gateway-keys.ts` (re-exported by this package's gateway fragment) because the workers fragment's `gateway_key_id` foreign key points at it and `api_keys.worker_id` points back — moving it wholesale would make platform import this package. Revisit when the workers extraction moves that fragment.

Every `src/<domain>/` folder has its own `README.md` map, carried over from the server and updated for the package boundary.

## Checks

`bun run --cwd packages/gateway typecheck` and `bun run --cwd packages/gateway test` (the pure unit suites that moved with the code). The host-composition integration suites — `gateway.test.ts`, `catalogue.test.ts`, `limits.test.ts`, `subscriptions.test.ts` — stay in `packages/server/src/<domain>/` as test-only folders and run with the server suites.
