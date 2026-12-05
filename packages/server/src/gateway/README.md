# gateway

The model-routing boundary: workspace providers, credentials, API keys, the model catalogue, routing/selection state, and the OpenAI-compatible HTTP surface. It distinguishes protocol adapter, model mapping, endpoint, credential/account, and schedulable upstream, and configuration is owner-only.

## Start here

- **Entry routers:** `router.ts` (`gatewayRouter`) with `providers-router.ts`, `credentials-router.ts`, `keys-router.ts`, `models-router.ts`, `routing-router.ts` (limits nest under `gateway.limits`).
- **Entry HTTP:** `http.ts` (`gatewayRoutes`, OpenAI-compatible completions/models).
- **Services:** `completions.ts` (`createCompletion` — the pipeline chatroom reuses; do not add a second model router), `connector.ts`, `routable.ts` (the one routable-set definition), `credentials.ts`, `keys.ts`, `providers.ts`, `internal-model.ts`, `usage.ts`, plus `routing/` and `openai/`.

## Allowed upstream imports

- **Allowed (tier 2 → tiers 0–2):** `secrets`, `workspaces`, `limits`, `subscriptions`, `db`, `ports`, `trpc`, `live`, and root `env.ts`.
- **Allowlisted exception:** `telemetry/capture` from `completions.ts` — capture must record every routed attempt; this gateway↔telemetry edge is the seam the `extract-gateway-package` / `extract-observability-package` changes remove (capture moves behind the jobs outbox/port).

## Spec

- [Gateway spec](../../../../openspec/specs/gateway/spec.md); secondary [Telemetry spec](../../../../openspec/specs/telemetry/spec.md) for capture.

## Tests

- **Primary:** `gateway.test.ts`; **also:** `catalogue.test.ts`, `routing/policy.test.ts`, `routing/failures.test.ts`, `openai/translator.test.ts`.

## Start here, not there

- Start in `router.ts`/`http.ts`, then the one service the task names; do not start in `connector.ts` for a plain CRUD bug — credentials/providers/keys each have their own router+service pair.
- Do not call provider APIs from routers; routing goes through `completions.ts`/`connector.ts` so limits, capture, and cooldowns apply uniformly.
