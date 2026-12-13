# Gateway decisions and extractions

## Why

System One decision models such as TypeSafe's Jev answer typed questions (`choice`, `noul`, `score`, `box` with calibrated probabilities) instead of generating prose, and OpenRouter exposes them over its alpha Decisions API (`POST /api/alpha/decisions`) plus the sibling Extractions API for typed fields. Radium cannot route, record, or test such models today, and its chat titles are LLM-only. Supporting both APIs in the Gateway — and using Extractions' typed `text` fields as an alternative title path alongside the current LLM one — removes the prompt-and-parse step for narrow, high-volume decisions while keeping titles working exactly as today when no decisions model is configured.

## What Changes

- Add a `decisions` catalogue model type (contracts enum, DB constraint, importer validation, models.dev classification by output modality), routable only through the new surfaces and excluded from chat listings.
- Add Gateway-key surfaces `POST /api/gateway/v1/decisions` and `POST /api/gateway/v1/extractions` in the full OpenRouter shapes (`model`, `state`, `questions`/`fields`, optional `assets`, `provider`, `user`, `session_id`, `trace`, extraction `reference_date`), routed and failed over like completions, answering typed answers verbatim — including per-question `refusal` answers, which pass through untouched and are never read as a negative verdict.
- Upstream dispatch goes through the AI SDK's experimental provider-spec decision/extraction models (`doDecide`/`doExtract`): connector factories per adapter (native SDK factories for OpenAI/Anthropic/Google, gateway-owned models over OpenRouter's alpha endpoints behind the same limit-capture fetch the connector already wraps); adapters without support answer an explicit capability error eligible for failover.
- Each committed call records one `decisions`-kind usage row (from change `gateway-embeddings`), priced from reported cost when the upstream reports it, else the offer's input rate.
- Chat titles gain an optional Extractions path: a workspace may configure a decisions model for titles (`titleDecisionsModel` setting, routable-validated like `titleModel`); when set, title generation extracts `title` and `emoji` text fields from the first prompt in memory and sanitizes them through the existing `sanitizeTitle`. Any extraction failure, refusal, null value, or unsupported field falls back to the current LLM title path. Both paths run through the normal Gateway capture workflow with the chat-attributed capture context (same enablement, record flags, and privacy filtering as the turn itself); the prompt is never stored as plaintext or queued on either path.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `gateway`: new requirement for decisions/extractions surfaces, refusals, failover, and usage; the catalogue gains a fourth model type.
- `chatroom`: the titles requirement gains the optional Extractions title path with LLM fallback, preserving the never-store-plaintext invariant.
- `telemetry`: title generation is captured through the normal chat-attributed workflow instead of bypassing capture (the content-sealing requirement's title exemption is removed).

## Impact

- `packages/contracts`: `modelTypeSchema` gains `decisions`; workspace settings gain `titleDecisionsModel` (stored column, defaults, update writer in the gateway models procedures next to `setTitleModel`); models.dev mapping classifies decisions models.
- `packages/gateway`: new `decisions/` service (request zod contracts, wire↔provider-spec translation, `doDecide`/`doExtract` dispatch incl. gateway-owned OpenRouter alpha models, answer pass-through) and routes in `http.ts`; connector gains `decisionModel`/`extractionModel` factories per adapter; `kind='decisions'` settlement.
- `packages/chatroom` + `packages/platform`: a `decisionsExtraction` context port (host-wired from the gateway service in `http/services.ts`, following the `completionModel` pattern) used by `titles.ts`; the settings read in platform `workspaces` resolves the new field to `null` when unroutable.
- `packages/server`: migration for the `models.type` check constraint and the `workspace_settings.title_decisions_model` column via `db:generate`.
- `apps/web`: the Chat preferences panel gains a decisions title-model picker listing routable decisions models.

## Out of scope

- Direct TypeSafe System One endpoints (`/systemone` with the TypeSafe SDK shape): OpenRouter dispatch covers Jev today; a direct adapter is a later add-on behind the same service seam.
- Using Decisions answers inside Chatroom beyond titles (tool gating, routing heuristics) — the Gateway surface makes that possible later without changing this change.
- Multimedia decision inputs beyond validated pass-through of `assets` and media parts; per-provider media support stays upstream-reported.
