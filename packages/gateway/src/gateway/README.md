# gateway

The model-routing boundary: workspace providers, credentials, API keys, the model catalogue, routing/selection state, and the multi-protocol HTTP surfaces (OpenAI Chat Completions, Embeddings and Responses, Anthropic Messages, Gemini Interactions, OpenRouter-shaped Decisions/Extractions) over one protocol-neutral pipeline. It distinguishes protocol adapter, model mapping, endpoint, credential/account, and schedulable upstream, and configuration is owner-only.

## Start here

- **Playground:** `playground.ts` binds the shared connector port and owner-only settings procedures. Chatroom calls the port with an authorized chat scope. Request and response schemas live in `contracts/gateway/{decisions,embeddings}`, with live operations in `contracts/gateway/playground`.

- **Entry routers:** `router.ts` (`gatewayRouter`) with `providers-router.ts`, `credentials-router.ts`, `keys-router.ts`, `models-router.ts`, `routing-router.ts` (limits nest under `gateway.limits`).
- **Entry HTTP:** `http.ts` (`createGatewayRoutes(resolveDeps)` — `POST /api/openai/v1/chat/completions`, `POST /api/openai/v1/embeddings`, `POST /api/openai/v1/responses`, `GET /api/openai/v1/models`, `POST /api/anthropic/v1/messages` + `GET /api/anthropic/v1/models` (`x-api-key` or Bearer), `POST /api/google/v1beta/interactions` + `GET /api/google/v1beta/models`, `POST /api/gateway/v1/decisions` + `POST /api/gateway/v1/extractions`, plus unified aliases `POST /api/v1/{chat/completions,responses,messages}` and `GET /api/v1/models` (same handlers for ACP provider redirect; the models shape is negotiated by the `anthropic-version` header)); `../index.ts` (`createGateway`) binds routes/completions/internal models to one deps object. Model listings are chat-only; embedding-type models serve only through `/embeddings`, decisions-type only through the decisions/extractions surfaces.
- **Services:** `pipeline.ts` (the protocol-neutral core — `createAISDKStream` canonical construction, settlement, `runCompletion` routing/failover/capture, catalogue type gate by usage `kind`), `completions.ts` (`createCompletion` — the thin Chat Completions adapter over the pipeline that chatroom reuses; do not add a second model router), `embeddings.ts` (`createEmbedding`/`runEmbeddingAttempt` — `embedMany` over the same pipeline, settling one `embedding`-kind row priced on input; zod wire types in `embeddings/types.ts`), `decisions/service.ts` (`createDecisions`/`createExtraction` + attempt runners — provider-spec `doDecide`/`doExtract` dispatch over the same pipeline, settling one `decisions`-kind row; wire↔spec translation in `decisions/translate.ts`, zod contracts in `decisions/types.ts`, gateway-owned OpenRouter alpha models in `decisions/openrouter-models.ts`, internal extraction model for chatroom titles in `decisions/internal-model.ts`), `connector.ts` (language + embedding + decision/extraction model factories per npm), `routable.ts` (the one routable-set definition), `credentials.ts`, `keys.ts`, `providers.ts`, `internal-model.ts`, `usage.ts` (settlement by `kind`), plus `routing/` and the per-format translators `openai/`, `anthropic/`, `responses/`, `interactions/`.

## Allowed upstream imports

- **Allowed:** the platform package (`platform/...`: secrets, workspaces, db fragments, ports, trpc, live), `contracts`, and the sibling `limits`/`subscriptions` folders inside this package. Deps (store, kv, secrets, config, capture sink) arrive via `../deps.ts`; capture is an injected port (`capture?`), never a telemetry import — the host wires its telemetry capture in `createServices`.

## Spec

- [Gateway spec](../../../../openspec/specs/gateway/spec.md); secondary [Telemetry spec](../../../../openspec/specs/telemetry/spec.md) for capture.

## Tests

- **Primary:** `gateway.test.ts` (host suite, kept in `packages/server/src/gateway/`); **also:** `catalogue.test.ts`, `multi-protocol.test.ts`, `embeddings.test.ts` and `decisions.test.ts` (host suites), `routing/policy.test.ts`, `routing/failures.test.ts`, `connector.test.ts`, `models-dev.test.ts`, `embeddings.test.ts`, `decisions.test.ts`, `openai/translator.test.ts`, `anthropic/translator.test.ts`, `responses/translator.test.ts`, `interactions/translator.test.ts` (moved to this package).

## Start here, not there

- Start in `router.ts`/`http.ts`, then the one service the task names; do not start in `connector.ts` for a plain CRUD bug — credentials/providers/keys each have their own router+service pair.
- Do not call provider APIs from routers; routing goes through `completions.ts`/`connector.ts` so limits, capture, and cooldowns apply uniformly.
