# Design

## Context

See proposal.md. Verified current state: `modelTypeSchema` already includes `"embedding"` and the DB check constraint allows it; `mapModelsDevModel` hardcodes `type: "chat"`; `local-ai-provider.ts` already delegates `embeddingModel` (unused); `connector.ts` factories return only language models; `chat_completions` (inserted by `recordCompletion`) has no operation-kind column. The AI SDK surface is `embed`/`embedMany` over a provider `embeddingModel`, supported by `@ai-sdk/openai`, `@ai-sdk/openai-compatible`, `@ai-sdk/google` (`.embedding(...)`, from change 1), and the OpenRouter provider; Anthropic has no embeddings API.

## Goals / Non-Goals

**Goals:**

- Embeddings through the same routing/failover/settlement machinery as completions, with type separation enforced at the Gateway boundary.
- Honest per-kind usage from day one (the decisions change reuses the `kind` column).

**Non-Goals:**

- In-product consumers of embeddings, vector storage, or Worker-local embedding registration.

## Decisions

- **One `embeddings.ts` service mirroring `completions.ts`, sharing the pipeline core.** It plans routing for the model, runs `embedMany` per attempt through `routeWithFailover`, and settles via the same `settle` path generalized with a kind. Embedding calls are not streamable, so there is no commit-on-first-payload subtlety: an attempt either returns all vectors or fails over. Alternative rejected: a parallel bespoke loop (duplicates cooldown, capture, and limit-adapter behavior).
- **`kind` column, not a new table.** Migration adds `chat_completions.kind text not null default 'completion'` with a check over `completion|embedding|decisions`. Activity/cost reads already scan this table; a separate embeddings table would fork every usage query. `finish_reason` for embeddings is `stop` by convention of the existing column, with `kind` carrying the distinction.
- **Type gate before routing.** `resolveRoutableProviders` callers (completions, embeddings) check the catalogue `models.type` first and answer the explicit mismatch 400. The routable set itself is unchanged (one definition); the gate is per-operation. `listRoutableModels` gains the existing type filter callers already apply for chat listings.
- **models.dev classification.** During mapping, a model is classified `embedding` when its id or modalities indicate an embedding model (to be pinned against the live models.dev payload in the spike task: known embedding ids carry `output` modality `embedding` or embedding naming); the import UI already lets the owner edit the mapped type, covering derivation misses without code changes. Existing rows are not rewritten.
- **Bounds:** max 2048 inputs per request (the strictest common upstream cap), each input a non-empty string; `dimensions` forwarded per-connector (`dimensions` provider option where supported), with SDK unsupported-feature warnings treated as capability failures eligible for failover, mirroring completion semantics.
- **Request contract is a zod schema.** `gateway/embeddings/types.ts` (mirroring `openai/types.ts`) defines the request body — `model`, `input` (string or string array, ≤2048 non-empty strings), optional positive-integer `dimensions`, `encoding_format` enum, optional `user` — plus the inferred response type. `http.ts` authenticates first, then `safeParse`s, answering the bounded 400 the other surfaces use; the service and the Playground procedure consume the parsed type, never raw JSON.
- **Local AI:** the `radium-local-ai` connector already delegates `embeddingModel`; because local registration is chat-only, no local embedding offer can be created in this change. The delegate stays (harmless) and serves manually configured compatible providers.
- **Capture stores the full embeddings payloads when opted in.** HTTP embeddings honor the key's capture setting through the generalized protocol-tagged capture hook (change 1) exactly like completions: when capture is enabled, attempts/timing/usage/fingerprints are always captured; sealed input content (the full `input` values) follows `records_inputs`, and sealed output content — the complete vectors in the served encoding (float arrays, or base64 when requested) — follows `records_outputs`. With a flag off (or no owner key) only fingerprints/metadata are stored. The captured output is the exact served payload with no truncation (bounded upstream by the ≤2048-input request bound and stored through the existing sealed-blob storage/dedup). The Logs/Activity `kind` is surfaced in `usage.generations` and as a Tag in the Gateway Logs panel so embedding rows are distinguishable from completions there.

## Risks / Trade-offs

- [models.dev derivation misclassifies an edge-case model] → Editable at import; misclassified chat models would fail the type gate loudly (explicit 400), never silently serve wrong vectors.
- [Upstream batch limits differ (Google batch endpoint, OpenAI 2048)] → The 2048 cap is the minimum common denominator; connectors chunk internally via `embedMany` maxParallelCalls defaults, and per-attempt errors fail over whole-request (vectors are all-or-nothing per attempt, never mixed across providers).
- [Cost estimation for embeddings reusing completion quotes] → Settlement estimates from `prompt_tokens × input rate` only; output/cache rates are ignored for kind `embedding` (asserted in tests).

## Migration Plan

`db:generate` migration for `kind` (additive, defaulted; existing rows read as completions). Rollback: revert code; the column is inert. Depends on `gateway-multi-protocol-apis` for the `@ai-sdk/google` connector and the pipeline-core extraction; `gateway-decisions` depends on the `kind` column.

## Open Questions

- None blocking; the models.dev derivation signal is pinned by the spike task before the mapping change.
