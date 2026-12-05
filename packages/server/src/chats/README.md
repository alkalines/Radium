# chats

Chatroom conversations: chats, sealed messages, visibility, chat-key binding, audience revocation, titles, and the leased/resumable generation turn. Chatroom owns conversations, agent configuration, and execution approvals; it uses the Gateway pipeline for completions and may use a Worker for host-dependent tools.

## Start here

- **Entry router:** `router.ts` (`chatsRouter`, including the spread generation procedures).
- **Entry HTTP:** `http.ts` (`chatRoutes`, the AI-SDK `POST /api/chat` handler — reuse Gateway's completion pipeline, never a second model router).
- **Policy:** `access.ts` (`authorizeChat`, `visibleIn` — one SQL predicate decides personal-vs-workspace visibility; personal chats stay private even from workspace owners).
- **Services:** `turn.ts` (`handleChatTurn`), `generation.ts` (lease), `generation-procedures.ts`, `messages.ts`, `audience.ts`, `keys.ts`, `sealing.ts`, `titles.ts` (`generateChatTitle`; `titleModelFor` picks `workspace.settings.titleModel ?? defaultModel` — the setting is written and routable-validated in `workspaces/settings.ts`, so a title-model bug spans those two files), `system-prompt.ts`.

## Allowed upstream imports

- **Allowed (tier 3 → tiers 0–3):** `gateway`, `e2ee/policy`, `files/chat-files`, `tools/runtime`, `auth/session`, `workspaces`, `db`, `ports`, `trpc`, `live`, `jobs`; the `http/services` import is type-only.
- **Allowlisted exceptions:** `acp/{commands,policy}` (ACP sessions are chat-bound — `router.ts`, `turn.ts`), `workers/{downlink,selection}` (host-dependent tools and ACP command wakeups), `notifications/session` (`turn.ts`), and `telemetry/gc` (`enqueueTelemetryGc` inside the chat-deletion transaction) — each removed by its extraction change (`extract-chatroom-package`, `extract-agent-runtime-package`, `extract-observability-package`), as recorded in the boundary-maps design.

## Spec

- [Chatroom spec](../../../../openspec/specs/chatroom/spec.md); secondary [E2EE spec](../../../../openspec/specs/e2ee/spec.md) and [Gateway spec](../../../../openspec/specs/gateway/spec.md).

## Tests

- **Primary:** `chats.test.ts`; **also:** `turn.test.ts` (generation turn/titles).

## Start here, not there

- Start in `access.ts` for any visibility question, `router.ts` for procedures, and `turn.ts` for generation; do not start in `http.ts` for a generation bug — the turn logic is in `turn.ts`/`generation.ts`.
- Do not weaken the single visibility predicate in `access.ts` with per-call-site checks; personal-chat privacy is enforced there.
