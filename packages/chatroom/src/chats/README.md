# chats

Chatroom conversations: chats, sealed messages, visibility, chat-key binding, audience revocation, titles, and the leased/resumable generation turn. Chatroom owns conversations, agent configuration, and execution approvals; it uses the Gateway pipeline for completions and may use a Worker for host-dependent tools.

## Start here

- **Entry router:** `router.ts` (`chatsRouter`, including the spread generation procedures).
- **Entry HTTP:** `http.ts` (`createChatRoutes`, the AI-SDK `POST /api/chat` handler over `ChatroomDeps` — completions run through the Gateway pipeline via the completion port, never a second model router — and `GET /api/openui/image`, the Rich UI image proxy in `../openui/image-proxy.ts`). Rich UI programs that do not render are repaired during the turn by `../tools/openui-repair.ts`.
- **Policy:** `access.ts` (`authorizeChat`, `visibleIn` — one SQL predicate decides personal-vs-workspace visibility; personal chats stay private even from workspace owners).
- **Services:** `turn.ts` (`handleChatTurn` over `ChatroomDeps`; `sessionNotificationKind` turn-end derivation lives here), `generation.ts` (lease), `generation-procedures.ts`, `messages.ts`, `audience.ts`, `keys.ts` (chat-key authority; `chatKeyProcedures` mount into the host's flat `e2ee.*` router), `sealing.ts`, `titles.ts` (`generateChatTitle` LLM path plus `generateChatTitleByExtraction` via `experimental_extract`; `titleModelFor` picks `workspace.settings.titleModel ?? defaultModel`, `titleDecisionsModelFor` the routable `titleDecisionsModel` for the extraction path — the settings are written and routable-validated in platform `workspaces/settings.ts` and the gateway models procedures, so a title-model bug spans those files; both paths run under `chatCaptureContext`), `system-prompt.ts`, `deletion.ts` (producer-side `chat.deleted`/`telemetry:gc` outbox registrations), `member-removal.ts` (the `workspace.member-removed` handler factory).

## Allowed upstream imports

- **Allowed:** `platform/*` (db/schema, ports, trpc, live, jobs, workspaces, `e2ee/policy`, `auth/session`, `rate-limit/limits`), `contracts/*`, `files/chat-files`, `tools/runtime`, `../e2ee/epochs` (the key rules shared with dashboards), `../dashboards/member-removal`, and downward gateway reads (`gateway/db/schema/gateway` catalogue tables, `gateway/routable`, `gateway/routing/failures` error formatting, `gateway/gateway/media` address classification).
- **Ports, never imports:** completions (`CompletionPort` — platform context `completionModel`, deps `completion`), title extraction models (`DecisionsExtractionPort` — platform context `decisionsExtraction`, deps `decisionsExtraction`), Worker selection (`WorkerSelectionPort`), ACP session/binding surface (`AcpChatPort`), Worker downlink notices (`ChatWorkerNotifier`), Worker chat tools (`ChatToolsPort`, HTTP only) and session notifications (`NotifyPort`, HTTP only) — all wired by the host composition root. Deletion reactions are outbox jobs (`chat.deleted`, `telemetry:gc` in `deletion.ts`), so this folder imports no acp/workers/telemetry/notifications code.

## Spec

- [Chatroom spec](../../../../openspec/specs/chatroom/spec.md); secondary [E2EE spec](../../../../openspec/specs/e2ee/spec.md) and [Gateway spec](../../../../openspec/specs/gateway/spec.md).

## Tests

- **Primary:** `chats.test.ts`; **also:** `turn.test.ts` (generation turn/titles) — both stay with the server suites in `packages/server/src/chats/` as host-composition tests.

## Start here, not there

- Start in `access.ts` for any visibility question, `router.ts` for procedures, and `turn.ts` for generation; do not start in `http.ts` for a generation bug — the turn logic is in `turn.ts`/`generation.ts`.
- Do not weaken the single visibility predicate in `access.ts` with per-call-site checks; personal-chat privacy is enforced there.
