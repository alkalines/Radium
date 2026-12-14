# Tasks

## 1. Catalogue type and settings storage

- [x] 1.1 Add `decisions` to `modelTypeSchema`, the DB type check constraint, the importer allowlist, and models.dev classification (output modality `decisions`, editable at import); verify with contracts unit tests and `bun run --cwd packages/server db:generate` producing the constraint migration, applied against `radium_test` when services are up
- [x] 1.2 Add `titleDecisionsModel` to workspace settings (contracts schema/defaults, platform access resolution nulling unroutable values, `workspace_settings` column via `db:generate`, gateway `setTitleModel`-sibling writer validating decisions-type routability plus an `availableDecisions` listing of routable decisions models); verify with catalogue/settings host tests mirroring the `titleModel` cases

## 2. Decisions service and surfaces

- [x] 2.1 Implement `gateway/decisions/` zod contracts (full OpenRouter envelope), wire↔provider-spec translation, and service dispatching through AI SDK provider-spec models (`doDecide`/`doExtract` with supported-type prechecks, answer pass-through incl. refusals, capability failover, `decisions`-kind settlement with reported-cost precedence), connector `decisionModel`/`extractionModel` factories per adapter (native OpenAI/Anthropic/Google, gateway-owned OpenRouter alpha models incl. `estimate`/`forecast`), and three-way `assertModelKind`; verify with service unit tests against mock decision/extraction models and a fake OpenRouter upstream (typed answers, refusal sibling, capability failover, estimate distribution, usage row)
- [x] 2.2 Mount `POST /api/gateway/v1/decisions` and `POST /api/gateway/v1/extractions` with shared Gateway-key auth, honor the key's capture setting (full sealed state including asset payloads under `records_inputs` and full sealed answers under `records_outputs` when opted in, fingerprints/metadata only otherwise), and exclude decisions models from chat/embedding listings and vice versa; verify with host HTTP tests (401 before body validation, type-mismatch 400s, listing exclusion, captured payload holds the full state/assets/answers with recording on and none with it off, `decisions` row visible via `usage.generations`)

## 3. Title generation via Extractions

- [x] 3.1 Add the `decisionsExtraction` context port (platform trpc context + host wiring in `http/services.ts` to a gateway internal extraction model, `(context, modelId) => Experimental_ExtractionModel` accepting the caller-supplied capture context) and `generateChatTitleByExtraction` in chatroom `titles.ts` calling `experimental_extract`; wire both title call sites (`turn.ts` first-turn titles and `generation-procedures.ts` regenerate) to pass the normal chat-attributed capture context (telemetry settings narrowed by `recordChatroomContent`, acting-user attribution — including into the existing LLM fallback call, which passes none today) with total fallback to the LLM path; verify with chatroom host tests (extraction title sealed, null-value guess used, refusal/failure falls back, title captured under the turn's flags when recording is on and fingerprint-only when the Chatroom switch is off, member personal-chat title capture unreadable to the owner, prompt absent as plaintext from DB rows)
- [x] 3.2 Add the decisions title-model picker to the Chat preferences panel (`apps/web/src/components/chatroom/preferences-panel.tsx`) listing routable decisions models from `gateway.models.availableDecisions`; verify with `bun run --cwd apps/web test` and `vite:build`

## 4. Verification

- [x] 4.1 Run `bun run --cwd packages/gateway test`, `bun run --cwd packages/server test src/gateway src/chats src/telemetry`, typechecks (`gateway`, `chatroom`, `contracts`, `server`, `platform`), root lint/format on touched paths, `openspec validate gateway-decisions --strict`, and update the gateway + chatroom package README maps for the new surfaces/title path; verify all pass (report DB-backed checks blocked if services are down)
