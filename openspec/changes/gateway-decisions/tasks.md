# Tasks

## 1. Catalogue type and settings storage

- [ ] 1.1 Add `decisions` to `modelTypeSchema`, the DB type check constraint, the importer allowlist, and models.dev classification (output modality `decisions`, editable at import); verify with contracts unit tests and `bun run --cwd packages/server db:generate` producing the constraint migration, applied against `radium_test` when services are up
- [ ] 1.2 Add `titleDecisionsModel` to workspace settings (contracts schema/defaults, platform access resolution nulling unroutable values, `workspace_settings` column via `db:generate`, gateway `setTitleModel`-sibling writer validating decisions-type routability); verify with catalogue/settings host tests mirroring the `titleModel` cases

## 2. Decisions service and surfaces

- [ ] 2.1 Implement `gateway/decisions/` zod contracts and service (bounded validation, OpenRouter-shaped bodies, answer pass-through incl. refusals, capability failover, `decisions`-kind settlement with reported-cost precedence) and the connector's OpenRouter decisions config; verify with service unit tests against a fake upstream (typed answers, refusal sibling, capability failover, usage row)
- [ ] 2.2 Mount `POST /api/gateway/v1/decisions` and `POST /api/gateway/v1/extractions` with shared Gateway-key auth, and exclude decisions models from chat/embedding listings and vice versa; verify with host HTTP tests (401 before body validation, type-mismatch 400s, listing exclusion)

## 3. Title generation via Extractions

- [ ] 3.1 Add the `decisionsExtraction` context port (platform trpc context + host wiring in `http/services.ts` to the gateway service, no capture context) and `generateChatTitleByExtraction` in chatroom `titles.ts`, wired into both title call sites with total fallback to the LLM path; verify with chatroom host tests (extraction title sealed, null-value guess used, refusal/failure falls back, prompt absent from DB rows)
- [ ] 3.2 Add the decisions title-model picker to the Chat preferences panel (`apps/web/src/components/chatroom/preferences-panel.tsx`) listing routable decisions models; verify with `bun run --cwd apps/web test` and `vite:build`

## 4. Verification

- [ ] 4.1 Run `bun run --cwd packages/gateway test`, `bun run --cwd packages/server test src/gateway src/chats`, typechecks (`gateway`, `chatroom`, `contracts`, `server`, `platform`), root lint/format on touched paths, and `openspec validate gateway-decisions --strict`; verify all pass (report DB-backed checks blocked if services are down)
