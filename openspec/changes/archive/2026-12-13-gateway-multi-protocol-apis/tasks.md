# Tasks

## 1. Pipeline extraction (behavior-preserving)

- [x] 1.1 Extract the protocol-neutral core (routing plan, failover loop, attempt capture, settlement, capture finish) from `packages/gateway/src/gateway/completions.ts` into `gateway/pipeline.ts`, leaving `createCompletion` as the Chat Completions adapter; verify with `bun run --cwd packages/gateway test` and the server gateway/chatroom suites (`gateway.test.ts`, `catalogue.test.ts`) passing with no diffs to expectations
- [x] 1.2 Move the AI SDK call construction (`getAISDKStream` core) behind the canonical-request seam in the pipeline, keeping `openai/translator.ts` request parsing and chunk encoding behavior identical; verify with `openai/translator.test.ts` passing unchanged
- [x] 1.3 Add `@ai-sdk/google` to `providerNpmSchema` (`packages/contracts`) and `SUPPORTED_NPM` (`models-dev.ts`), and the connector factory in `connector.ts` via `google.interactions(model)`; verify with `bun run --cwd packages/contracts typecheck` and a connector unit test asserting the interactions model id and hosted-auth rejection for `google-vertex`
- [x] 1.4 Generalize the capture port (`packages/gateway/src/deps.ts`) and the observability sink (`packages/observability/src/telemetry/capture.ts`) from OpenAI-typed chunk/response hooks to a protocol-tagged opaque-payload hook: Chat Completions decomposition unchanged, other protocols capture attempts/timing/usage/status plus sealed-or-fingerprint payload blobs under the existing record flags; verify with `bun run --cwd packages/server test src/telemetry` (existing capture suites unchanged) and a new sink unit test for a non-Chat-Completions payload

## 2. Anthropic Messages surface

- [x] 2.1 Add `gateway/anthropic/types.ts` zod schemas (Messages request body; inferred response and stream-event types) and the `gateway/anthropic/` translator (request → canonical conversion, SDK parts → Messages SSE events, non-streaming Message assembly, Anthropic error envelope) with `max_tokens` defaulting to the routed offer's `max_output`; verify with schema unit tests (valid/invalid bodies) and translator unit tests covering text, tool use/result, and thinking-signature round-trip
- [x] 2.2 Mount `POST /api/anthropic/v1/messages` and `GET /api/anthropic/v1/models` in `gateway/http.ts`, accepting `x-api-key` or Bearer Gateway keys through the existing `authenticateGatewayKey`; verify with a host HTTP test against a fake upstream asserting the SSE event sequence, one usage row, and 401 for a revoked key on both headers

## 3. OpenAI Responses surface

- [x] 3.1 Add `gateway/responses/types.ts` zod schemas (Responses request body; inferred response and `response.*` stream-event types) and the `gateway/responses/` translator (`input` items → canonical conversion, SDK parts → typed output items and stream events, OpenAI error envelope) refusing `previous_response_id` and `store: true` with explicit 400s before routing; verify with schema unit tests and translator unit tests covering message, reasoning, and function-call items
- [x] 3.2 Mount `POST /api/openai/v1/responses` in `gateway/http.ts` reusing the existing models listing and auth; verify with a host HTTP test asserting JSON and streaming shapes, one usage row each, and the explicit 400s

## 4. Gemini Interactions surface

- [x] 4.1 Add `gateway/interactions/types.ts` zod schemas (Interactions request body with `steps`, `system_instruction`, `tools`, `generation_config`; inferred Interaction and step-event types) and the `gateway/interactions/` translator (SDK parts → step events; Google error envelope) refusing `previous_interaction_id` and `background: true` with explicit 400s; verify with schema unit tests and translator unit tests covering text output, thought steps, and function call/result steps
- [x] 4.2 Mount `POST /api/google/v1beta/interactions` and route `@ai-sdk/google` providers through `google.interactions(...)`; verify with a host HTTP test against a fake Google upstream asserting the Interaction response, one usage row, and capability failover when the upstream rejects the shape

## 5. Cross-surface guarantees and verification

- [x] 5.1 Assert in host tests that revocation, tombstoned-provider absence, cooldown failover (no retry after first payload), and capture-on/off behavior hold on all four surfaces; verify with `bun run --cwd packages/server test src/gateway`
- [x] 5.2 Run `bun run --cwd packages/server typecheck`, `bun run lint packages/gateway packages/contracts packages/server`, `bun run format:check` on touched paths, and `openspec validate gateway-multi-protocol-apis --strict`; verify all pass
- [x] 5.3 Update the README maps touched by the new surfaces (`packages/gateway/src/gateway/README.md` entry HTTP/services, `packages/observability/src/telemetry/README.md` capture port) to name the new routes and the generalized capture hook; verify by re-reading the maps against the landed entry files

## 6. Protocol compatibility and review

- [x] 6.1 Chat Completions: preserve reasoning, sampling and URL-only file semantics; verify adapter regressions.
- [x] 6.2 Messages: preserve signatures, cache and stop facts, structured output, strict and multimodal function turns and URL documents; verify native event fixtures.
- [x] 6.3 Responses: preserve replay, configuration and structured tool outputs, support compaction and URL files and number terminal-aware events; verify JSON and SSE.
- [x] 6.4 Interactions: honor native thinking, format, modality, tier, function and URL media controls, stateless requests and usage; verify adapter fixtures.
- [x] 6.5 OpenRouter: apply shared preferences, parameter and price filters, model alternatives, reasoning and session extensions, metadata and sampling; verify restricted routing.
- [x] 6.6 Integrate discovery, connector options, safe URL forwarding, capture, settlement and cancellation; cover failover and capture across surfaces in host tests.
- [x] 6.7 Independently review each API, resolve findings, then review the integrated changes and verify adapter fixtures, types and formatting.
- [x] 6.8 Verify the Gateway, Chatroom turn and telemetry capture host suites against the isolated Postgres and Valkey test services.
