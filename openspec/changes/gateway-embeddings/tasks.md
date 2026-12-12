# Tasks

## 1. Catalogue classification and usage kind

- [ ] 1.1 Spike the live models.dev payload for embedding entries and pin the classification signal, then make `mapModelsDevModel` (`packages/contracts/src/gateway/models-dev.ts`) default embedding models to type `embedding` (still editable at import); verify with contracts unit tests over fixture payloads (embedding id, chat id, output-modality signal)
- [ ] 1.2 Add `chat_completions.kind` (check `completion|embedding|decisions`, default `completion`) via the gateway schema fragment and `bun run --cwd packages/server db:generate`; verify with `bun run --cwd packages/server db:migrate` against `radium_test` when services are up and a round-trip insert test

## 2. Connector and service

- [ ] 2.1 Extend `connector.ts` so each factory also exposes `embeddingModel(modelId)` (OpenAI, OpenAI-compatible, OpenRouter, Google `.embedding(...)`, local-AI delegate kept; Anthropic throws the capability error); verify with connector unit tests per npm including the Anthropic capability case
- [ ] 2.2 Add `gateway/embeddings/types.ts` zod schemas (request body: `model`, `input` string|string[] ≤2048 non-empty, optional positive `dimensions`, `encoding_format` enum, optional `user`; inferred response type) and implement `gateway/embeddings.ts` over the shared pipeline core (type gate, `embedMany` attempts with failover, `dimensions`/`encoding_format` handling) settling exactly one `embedding`-kind usage row priced on input; verify with schema unit tests (bounds, encodings) and service unit tests against fake connectors (failover, capability dimensions failure, wrong-type refusal)

## 3. HTTP surface and verification

- [ ] 3.1 Mount `POST /api/openai/v1/embeddings` in `gateway/http.ts` with the shared Gateway-key auth and OpenAI error envelope, and exclude embedding models from chat model listings/`gateway.models.available`; verify with host HTTP tests (batch order, base64 format, 401/404/400 mapping, listing exclusion)
- [ ] 3.2 Extend catalogue/import host tests for the embedding classification scenario and run `bun run --cwd packages/server test src/gateway`, `bun run --cwd packages/gateway test`, typechecks for `packages/gateway`/`packages/contracts`/`packages/server`, root lint/format on touched paths, and `openspec validate gateway-embeddings --strict`; verify all pass (report DB-backed checks as blocked if compose services are not up)
