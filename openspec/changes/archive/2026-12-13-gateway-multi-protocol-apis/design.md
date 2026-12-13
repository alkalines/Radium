# Design

## Context

`packages/gateway/src/gateway/completions.ts` (430 lines) owns routing, capture, settlement, and SSE framing for Chat Completions, and `openai/translator.ts` (~1,400 lines) owns translating between the Chat Completions wire format and the AI SDK (`streamText` + `toUIMessageStream`, re-emitting OpenAI chunks). Three more wire formats must not be folded into those two files. Upstream, the connector already speaks the target APIs: `@ai-sdk/anthropic` calls the Messages API, `@ai-sdk/openai` calls the Responses API, and `@ai-sdk/google` (new) exposes `google.interactions(...)` for the Interactions API and `google.embedding(...)` for embeddings. Verified externally (Dec 2026): Google documents no Open Responses/Responses endpoint — its OpenAI-compatibility layer speaks Chat Completions — while the Interactions API is GA; the Open Responses spec is an OpenAI-Responses-shaped superset with the same `POST /responses` core. So inbound surfaces are Gateway translations over the AI SDK pipeline, never pass-throughs.

## Goals / Non-Goals

**Goals:**

- One protocol-neutral generation core (routing failover, attempt capture, one-row settlement) shared by all surfaces.
- One translator folder per wire format, each owning only its request/response/stream-event conversion.
- Zero observable change to Chat Completions and to the Chatroom completion path.

**Non-Goals:**

- Persisting upstream response/interaction state for `previous_response_id` / `previous_interaction_id` chaining (refused explicitly in v1).
- A second model router, per-surface usage tables, or protocol-specific routing policy.

## Decisions

- **Split `completions.ts`; do not extend it.** Extract the surface-neutral core into `gateway/pipeline.ts`: `planRouting` + `routeWithFailover` attempt loop, `withAttemptRecording`, `settle` (cost estimate + `recordCompletion`), and capture begin/finish — parameterized by a canonical generation request and an attempt callback. `completions.ts` keeps the Chat Completions HTTP-shaped entry (`createCompletion`) as a thin adapter. Alternative rejected: adding three more functions to `completions.ts` (the file already mixes orchestration, SSE framing, and error mapping).
- **Canonical stream = AI SDK stream parts, not UI chunks.** Each translator converts its wire request into one canonical request (`ModelMessage[]`, tools, tool choice, sampling, reasoning, service tier), calls the shared `streamText` core, and encodes the SDK's full stream parts (`text-delta`, `reasoning-delta`, `tool-input-*`, `finish`, `error`, provider metadata) into its own wire events. The existing OpenAI translator moves onto the same parts so there is one place that interprets provider metadata (reasoning signatures, encrypted reasoning, cache facts). Alternative rejected: encoding Responses/Messages events from `toUIMessageStream` UI chunks, which drops block/item ids and signature deltas those formats must preserve.
- **Upstream choice stays the provider snapshot's `npm`.** `@ai-sdk/google` joins `providerNpmSchema`/`SUPPORTED_NPM`; its connector builds `google.interactions(modelId)`. Models.dev `google` providers (AI Studio API key) import as before; `google-vertex` stays unsupported (OAuth/service-account auth is a different credential shape, out of scope).
- **Stateful chaining refused, not faked.** `previous_response_id`, `previous_interaction_id`, `background: true`, and `store: true` answer explicit 400s before routing, matching the existing Chat Completions refusal style. Storing Gateway-side state in Valkey and expanding history is recorded as a follow-up change, not smuggled into this one.
- **Anthropic `max_tokens` default.** The Messages API requires it; the translator fills the routed offer's `max_output` when absent (the routing plan already resolved the offer), and passes explicit values through unchanged.
- **Auth accepts both Anthropic credential headers.** `authenticateGatewayKey` is unchanged; the Anthropic route additionally reads `x-api-key`. Revocation semantics are inherited, not reimplemented.
- **Wire contracts are zod schemas per translator folder.** Each of `anthropic/`, `responses/`, and `interactions/` owns a `types.ts` mirroring `openai/types.ts`: a zod request-body schema (the only runtime-parsed shape — `safeParse` runs in `http.ts` after authentication, before routing, exactly as Chat Completions does today, so unauthenticated callers never receive schema details) plus inferred response/stream-event types the encoder constructs against. The canonical pipeline request stays a trusted in-process TypeScript type built by the translators, and upstream responses stay owned by the AI SDK's own parsing — zod is applied at Radium's boundaries, not re-validating SDK output.
- **Capture port generalizes from OpenAI chunks to protocol-tagged payloads.** Today's `GatewayCaptureHandle` hooks are typed to Chat Completions chunks/responses and the observability sink decomposes requests into chat message nodes. The pipeline core replaces those hooks with one protocol-tagged opaque-payload hook (plus the existing attempt/generation/finish hooks); Chat Completions keeps today's decomposed node capture byte-for-byte, while Messages/Responses/Interactions capture attempts, timing, usage, status, and sealed/fingerprinted raw payload blobs gated by the existing `records_inputs`/`records_outputs` flags, without message-node decomposition in this version. Capture still begins before routing (config errors captured), finishes on every exit, and never fails the request path.

- **Compatibility belongs at the boundary.** Normalize workspace routing restrictions before selecting an offer and preserve them across model fallback. Resolve connector options from validated fields, not arbitrary request passthrough. Forward file URLs only to providers that accept them without a Gateway download. Keep storage disabled on Google and OpenAI independently of telemetry. Stream commitment is distinct from token timing; terminal status and upstream identity come from provider events, not generated client ids.

## Risks / Trade-offs

- [Reasoning round-trip fidelity differs per format (Anthropic signatures, OpenAI encrypted content)] → The canonical part stream carries `providerMetadata` untouched; each encoder emits only the fields its format defines, and the existing OpenAI translator tests move with the refactor as the regression net, plus new per-surface round-trip tests against fake upstreams.
- [Translator refactor regresses Chat Completions streaming edge cases (reasoning_details, custom tools, cache-write TTL facts)] → Refactor lands first, behind the existing gateway/chatroom suites passing unchanged, before any new surface is added.
- [Interactions models are a subset (Gemini 3+ families)] → A routed `@ai-sdk/google` offer whose upstream rejects the Interactions shape surfaces as a normal upstream failure with failover, per existing routing policy; such providers remain reachable via OpenRouter/openai-compatible snapshots as today.

## Migration Plan

No data migration. Land in order: pipeline extraction (behavior-preserving), Anthropic surface, Responses surface, Interactions surface + Google connector. Each step is independently revertible; the routes are additive mounts in `createGatewayRoutes`.

## Open Questions

- None blocking. Whether Gateway-held Valkey state for chaining lands later is a separate proposal.
