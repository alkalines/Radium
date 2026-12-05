# chats

Chatroom conversations: chats, sealed messages, visibility, chat-key binding, audience revocation, titles, and the leased/resumable generation turn. Chatroom owns conversations, agent configuration, and execution approvals; it uses the Gateway pipeline for completions and may use a Worker for host-dependent tools.

## Start here

- **Entry router:** `router.ts` (`chatsRouter`, including the spread generation procedures).
- **Entry HTTP:** `http.ts` (`createChatRoutes`, the AI-SDK `POST /api/chat` handler over `ChatroomDeps` — completions run through the Gateway pipeline via the completion port, never a second model router).
- **Policy:** `access.ts` (`authorizeChat`, `visibleIn` — one SQL predicate decides personal-vs-workspace visibility; personal chats stay private even from workspace owners).
- **Services:** `turn.ts` (`handleChatTurn` over `ChatroomDeps`; `sessionNotificationKind` turn-end derivation lives here), `generation.ts` (lease), `generation-procedures.ts`, `messages.ts`, `audience.ts`, `keys.ts` (chat-key authority; `chatKeyProcedures` mount into the host's flat `e2ee.*` router), `sealing.ts`, `titles.ts` (`generateChatTitle`; `titleModelFor` picks `workspace.settings.titleModel ?? defaultModel` — the setting is written and routable-validated in platform `workspaces/settings.ts`, so a title-model bug spans those two files), `system-prompt.ts`, `deletion.ts` (producer-side `chat.deleted`/`telemetry:gc` outbox registrations), `member-removal.ts` (the `workspace.member-removed` handler factory).

## Allowed upstream imports

- **Allowed:** `platform/*` (db/schema, ports, trpc, live, jobs, workspaces, `e2ee/policy`, `auth/session`), `contracts/*`, `files/chat-files`, `tools/runtime`, and downward gateway reads (`gateway/db/schema/gateway` catalogue tables, `gateway/routable`, `gateway/routing/failures` error formatting).
- **Ports, never imports:** completions (`CompletionPort` — platform context `completionModel`, deps `completion`), Worker selection (`WorkerSelectionPort`), ACP session/binding surface (`AcpChatPort`), Worker downlink notices (`ChatWorkerNotifier`), Worker chat tools (`ChatToolsPort`, HTTP only) and session notifications (`NotifyPort`, HTTP only) — all wired by the host composition root. Deletion reactions are outbox jobs (`chat.deleted`, `telemetry:gc` in `deletion.ts`), so this folder imports no acp/workers/telemetry/notifications code.

## Spec

- [Chatroom spec](../../../../openspec/specs/chatroom/spec.md); secondary [E2EE spec](../../../../openspec/specs/e2ee/spec.md) and [Gateway spec](../../../../openspec/specs/gateway/spec.md).

## Tests

- **Primary:** `chats.test.ts`; **also:** `turn.test.ts` (generation turn/titles) — both stay with the server suites in `packages/server/src/chats/` as host-composition tests.

## Start here, not there

- Start in `access.ts` for any visibility question, `router.ts` for procedures, and `turn.ts` for generation; do not start in `http.ts` for a generation bug — the turn logic is in `turn.ts`/`generation.ts`.
- Do not weaken the single visibility predicate in `access.ts` with per-call-site checks; personal-chat privacy is enforced there.
