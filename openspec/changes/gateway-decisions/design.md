# Design

## Context

See proposal.md. Verified externally (Dec 2026): OpenRouter's Decisions API is `POST /api/alpha/decisions` with `{model, state, questions:{key:{type:noul|choice|score|box, instructions, criteria?}}, assets?}` and answers `{id, model, provider, answers:{key:{type, ...probabilities/confidence}}, usage:{input_tokens, output_tokens, cost}}`; Extractions is `POST /api/alpha/extractions` with `{model, state, fields:{key:{type:text|number|date|..., instructions?}}}` answering `{answers:{key:{type, value|null, guess?, confidence?, p_null?}}, usage}`. Both are alpha (shape may change), model support is per-model (unsupported types answer upstream 400), and Jev (`typesafe/jev-*`) is the reference decisions model. There is no AI SDK decisions abstraction, so this service is plain `fetch` through the connector's existing limit-capture fetch wrapper, not `streamText`. Current seams: `titleModelFor`/`generateChatTitle` in chatroom `titles.ts`, the host-wired `completionModel` context port, `workspace_settings` columns resolved in platform `workspaces/access.ts`, and `setTitleModel` validation in the gateway models procedures.

## Goals / Non-Goals

**Goals:**

- Decisions/Extractions judged by the same routing, failover, credential, and usage rules as every other Gateway operation.
- Title generation gains an extraction path with a hard fallback to today's LLM behavior.

**Non-Goals:**

- Direct TypeSafe endpoints, decisions inside the chat generation loop, or stabilizing the alpha upstream shape-drift (handled by version-pinning our zod contracts and failing explicitly).

## Decisions

- **Inbound namespace `/api/gateway/v1/decisions|extractions`, bodies OpenRouter-shaped.** Mirroring the upstream `/api/alpha/...` path would imply the Gateway _is_ the alpha upstream; the bodies stay byte-compatible so OpenRouter clients repoint by base URL only. Zod contracts live in `packages/gateway/src/gateway/decisions/types.ts`, bounded to the strictest documented limits (key regex `^[A-Za-z0-9_-]{1,64}$`, ≤100 questions/fields, asset `format` enum + padded-base64 pattern, state depth bound) — the upstream remains the authority for per-model support.
- **Upstream dispatch keyed by adapter, not by model type alone.** `createRoutedProvider` additionally exposes a `decisions` config only for npm `@openrouter/ai-sdk-provider`: `{endpoint: <origin of snapshot api>/api/alpha/decisions|extractions, apiKey, fetch(limit-wrapped)}`. Origin derivation: the snapshot `api` for OpenRouter is `https://openrouter.ai/api/v1`; the alpha endpoints share the origin. Other npm kinds return the capability error, which the failover loop treats like completion capability failures. Alternative rejected: guessing `<api>/decisions` for every provider (wrong for compatible endpoints, silently broken).
- **Answers pass through as validated-opaque.** Response parsing validates the envelope (`model`, `answers` record, `usage`) and keeps each answer object as-is after a check that its `type` is one of the known discriminators (unknown types pass through too — clients must branch on `type` anyway, and forward-compat beats false precision here). Refusals are data, never errors.
- **Usage kind `decisions`** (column from `gateway-embeddings`): prompt=input_tokens, completion=output_tokens from the upstream usage block; cost precedence reported `usage.cost` → input-rate estimate, mirroring `settle`.
- **Title path: new settings field + new context port.** `workspace_settings.title_decisions_model` (contracts `titleDecisionsModel`, nullable) is validated by the gateway models procedures exactly like `titleModel` but against decisions-type routable slugs, and resolves to `null` in `workspaces.settings` when unroutable. Chatroom gains a `decisionsExtraction` port on the platform tRPC context (host-wired in `http/services.ts` to the gateway decisions service), following the `completionModel` precedent so chatroom never imports gateway internals beyond catalogue reads. `titles.ts` gains `generateChatTitleByExtraction(port, slug, prompt)` extracting two `text` fields (`title` with ≤32-char/2–5-word instructions, `emoji` with exactly-one-emoji instructions), then `sanitizeTitle({emoji: value??guess??"", title: value??guess??""})`. Callers (`turn.ts`, `generation-procedures.ts`) try extraction first only when `titleDecisionsModel` is set and routable, catch _everything_ (including prompt-echoing provider errors, which are never forwarded), and fall through to the existing LLM path. Both paths receive the normal capture context: the same chat-attributed context the turn already derives (workspace telemetry settings narrowed by `recordChatroomContent`, attributed to the acting user; absent when telemetry is disabled) — today neither title call site passes it, so wiring it into both the extraction port call and the LLM fallback `completionModel` call is part of this change, putting title capture under exactly the turn's flags and privacy filtering with no special-cased observability path.
- **Catalogue type `decisions`:** additive enum value requires the DB check-constraint migration (`models_type_check`) and the importer allowlist update; models.dev derivation uses the `decisions` output modality (the same filter OpenRouter documents for listing decisions models), editable at import like embeddings.
- **HTTP capture stores the full decisions/extractions payloads when opted in.** The served routes honor capture through the generalized protocol-tagged hook exactly like completions: attempts/timing/usage/fingerprints always when enabled, the full sealed `state` (including complete `assets` payloads) only under `records_inputs`, and the full sealed answers only under `records_outputs`; with a flag off (or no owner key) only fingerprints/metadata are stored. Title traffic is captured through the normal workflow (next bullet), as are Playground calls by their own change; both also write usage rows visible in Gateway Logs via the normal settlement path — no direct-to-observability emission anywhere.

## Risks / Trade-offs

- [Alpha upstream shape drift breaks parsing] → Contracts are ours, versioned by the zod schemas; unknown answer fields/types pass through, missing required envelope fields map to a 502-class upstream failure with failover. A drift that renames `answers` would fail loudly in tests against recorded fixtures.
- [Extraction `text` fields on some models are extraction-only (value must appear in state) and cannot compose a title] → The instructions ask for a composed title; if the model returns null/guess-only/empty, sanitization + LLM fallback covers it. The spike task records which reference models actually compose, but the spec holds either way because fallback is specified behavior.
- [Title prompt now leaves to a second provider class] → In-memory only as a plaintext source and never queued or stored plaintext; captured through the normal chat-attributed workflow (sealed-or-fingerprint-only per the Chatroom record flags, privacy-filtered reads), exactly like the LLM title path and the turn itself.

## Migration Plan

Migrations: `models` type check widened, `workspace_settings.title_decisions_model` added nullable. Both additive; rollback is code-only. Depends on `gateway-embeddings` for the `kind` column; independent of `acp-gateway-providers`. Land order: catalogue type → decisions service/surfaces → settings + port → titles → picker UI.

## Open Questions

- None blocking. Whether Jev-class models compose titles well enough to recommend is a product evaluation after the playground ships, not a spec question.
