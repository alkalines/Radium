# Gateway multi-protocol APIs

## Why

The Gateway speaks only OpenAI Chat Completions inbound (`POST /api/openai/v1/chat/completions`, `GET /api/openai/v1/models`), so clients and ACP agents that natively speak the Anthropic Messages API, the OpenAI Responses API, or the Gemini Interactions API cannot use the Gateway at all — even though its upstreams already speak those APIs through the AI SDK. Adding the three inbound wire formats over the one existing routing, usage, and capture pipeline makes the Gateway reachable by those clients without a second model router.

## What Changes

- Add an Anthropic Messages surface: `POST /api/anthropic/v1/messages` (JSON + SSE) and `GET /api/anthropic/v1/models`, accepting either `x-api-key` or `Authorization: Bearer` Gateway credentials.
- Add an OpenAI Responses surface: `POST /api/openai/v1/responses` (JSON + typed SSE events) in the Open Responses shape, sharing the existing `/api/openai/v1/models` listing.
- Add a Gemini Interactions surface: `POST /api/google/v1beta/interactions` (JSON + SSE) in the Interactions `steps` shape, stateless in v1 (see Out of scope).
- Extract the completion pipeline (routing failover, one-usage-row settlement, telemetry capture attempts) out of the Chat Completions adapter into a protocol-neutral core, with one translator folder per wire format; `createCompletion` becomes the thin Chat Completions adapter over that core and its observable behavior does not change.
- Add `@ai-sdk/google` as a supported provider adapter package whose chat models call `google.interactions(...)`; Google providers imported from models.dev become connectable for the first time.
- Every new surface authenticates by Gateway key with immediate revocation, records exactly one usage row per committed completion, honors the capture setting, never retries after emitted stream output, and answers configuration and capability errors explicitly instead of silently dropping unsupported parameters.
- Support workspace routing preferences, ordered model fallback, opt-in routing metadata, price and parameter restrictions, session affinity, reasoning replay, structured output and URL media across compatible surfaces. Add Google model discovery and Anthropic pagination.

## Capabilities

### New Capabilities

- None. The Gateway capability absorbs the new surfaces.

### Modified Capabilities

- `gateway`: the OpenAI-compatible routes requirement becomes a multi-surface requirement, and new requirements cover the Anthropic Messages, OpenAI Responses, and Gemini Interactions surfaces, their model listings, and the shared authentication/usage guarantees.
- `telemetry`: capture generalizes from Chat-Completions-shaped hooks to protocol-tagged payloads so the new surfaces are captured (attempts, timing, usage, sealed-or-fingerprint blobs) without fabricating chat message nodes.

## Impact

- `packages/gateway`: `http.ts` mounts the new routes; `completions.ts` and `openai/translator.ts` are refactored behind a shared pipeline core; new `anthropic/`, `responses/`, and `interactions/` translator folders; `connector.ts` gains the `@ai-sdk/google` connector; new direct dependency `@ai-sdk/google`.
- `packages/contracts`: `providerNpmSchema` and `SUPPORTED_NPM` gain `@ai-sdk/google`.
- `packages/chatroom`: no behavior change; its completion path keeps calling the same pipeline entry point (guarded by existing turn/title tests).
- `packages/observability`: the capture sink accepts the generalized protocol-tagged payload hook; reads unchanged.
- No schema migration: provider snapshots are `jsonb` and already tolerate the new adapter value.

## Out of scope

- Stateful chaining on the new surfaces: `previous_response_id` (Responses) and `previous_interaction_id` (Interactions) are refused explicitly in v1 rather than silently ignored, because the Gateway does not persist upstream response/interaction state and a chained request must never be routed to a different provider than the one that issued the id. Server-side state held by the Gateway is a later change.
- Background execution (`background=true`), stored-response retrieval/cancel/delete endpoints, and provider-hosted tools beyond what the AI SDK translators already map.
- Vertex AI authentication: the new Google connector covers API-key (AI Studio) providers only.
- Plugins, server tools, beta configuration, additional authentication methods, zero-data-retention policy and file uploads. Documents, files, audio and video are URL-only; existing inline images remain supported.
