# Gateway embeddings

## Why

The catalogue already knows embedding models (`modelTypeSchema` includes `"embedding"`), but the Gateway cannot serve them: models.dev import hardcodes every model to type `chat`, no connector exposes an embedding model, and there is no embeddings HTTP surface. Embedding support is also a prerequisite for testing embedding models in the Playground and for any future retrieval features, so the serving path should land properly — routing, failover, usage, and catalogue classification included — rather than as a stub.

## What Changes

- Add `POST /api/openai/v1/embeddings` (Gateway-key authenticated) accepting `model`, `input` (string or string array), optional `dimensions`, `encoding_format`, and `user`, answering the OpenAI embeddings shape with per-input vectors in request order and token usage.
- Connector factories gain `embeddingModel` per provider adapter: OpenAI, OpenAI-compatible, OpenRouter, and Google (`google.embedding(...)`); providers without embeddings answer a capability error that fails over like completions, and Anthropic (no embeddings API) is always such a provider.
- Catalogue import classifies embedding models as type `embedding` (derived during models.dev mapping, still editable in the import UI before submission); a `chat_completions.kind` column distinguishes completion, embedding, and decisions usage rows so Activity and cost estimates stay honest per operation.
- Embedding models are routable only for embeddings and chat models only for completions: the wrong operation for a model's type is refused explicitly before any upstream call, and model listings for chat surfaces exclude embedding models.
- Each committed embeddings call records exactly one usage row priced on input tokens at the offer's input rate, under the same cooldown/failover and capture rules as completions.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `gateway`: new requirement for the embeddings surface, type-separated routability, and per-kind usage recording.

## Impact

- `packages/gateway`: new `embeddings` service beside `completions.ts` reusing `routeWithFailover` and settlement; `connector.ts` factories expose `embeddingModel`; `http.ts` mounts the route; `usage.ts` records by kind.
- `packages/contracts`: models.dev mapping derives the embedding type; no snapshot-shape change (embedding offers reuse `ProviderModel` pricing/context fields, with `max_output` unused).
- `packages/server`: Drizzle migration adds `chat_completions.kind` (default `completion`) through `db:generate`; gateway catalogue/import tests extended.
- `packages/worker` / local AI: unchanged. Registering Worker-local embedding models stays out of scope (local registration is chat-only today); a manually configured OpenAI-compatible embedding provider works through the generic connector.

## Out of scope

- Any consumer of embeddings inside Radium (search, retrieval, clustering): this change serves embeddings through the Gateway and records them; it does not add a product feature on top.
- Multimodal embedding inputs (image/audio parts) beyond what each upstream connector accepts from plain text inputs.
- Re-embedding or backfilling existing catalogue rows: misclassified existing embedding models stay `chat` until an owner re-imports or edits them.
