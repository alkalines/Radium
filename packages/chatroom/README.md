# chatroom

The conversations domain, extracted from `packages/server` by the `extract-chatroom-package` change: chats, sealed messages, visibility, chat-key binding, audience revocation, titles, the leased/resumable generation turn, tools/MCP/Code Mode selection and runtime, chat attachments, and the pending-upload sweep. This package is used as `chatroom/...`; it depends on `platform`, `contracts`, and read-only gateway catalogue surfaces (`gateway/db/schema/gateway`, `gateway/routable`, `gateway/routing/failures`) — never on `packages/server`, ACP, workers, telemetry, or notifications code. The host composition root (`packages/server/src/http/services.ts`) wires those domains' services in as ports.

## Exports

- `.` (`src/index.ts`) — `createChatroom(deps)`, the service factory the host calls once per process: the bound chat HTTP routes (`POST /api/chat`, `GET /api/chat/:id/stream`).
- `./deps` — `ChatroomDeps` and the `ChatToolsPort`/`NotifyPort` types the HTTP surface needs beyond the platform context ports.
- `./chats/router` — the tRPC fragment mounted as `chats.*` (generation procedures spread in); `./tools/router` — mounted as `tools.*`; `./chats/keys` — `chatKeyProcedures`, mounted by the host into the flat `e2ee.*` router (`packages/server/src/e2ee/router.ts`).
- `./dashboards/router` — mounted as `dashboards.*`; `./dashboards/permissions` — `permissionsRouter`, mounted as `permissions.*`.
- `./chats/*`, `./tools/*`, `./files/*` — deep modules (access/audience/turn/generation, tool resolution/runtime/interactions, `chat-files` linking/inlining and the `sweep`).

## Boundaries

- Ports are explicit, in two shapes mirroring the gateway package: tRPC procedures read the per-request database and the host-wired ports from the platform context (`completionModel`, `workerSelection`, `acpChat`, `notifyChatWorkers` — shapes defined in `platform/trpc/context.ts`); the HTTP turn takes `ChatroomDeps` (auth/ports/streams plus the completion, chat-tools, ACP and notify ports). No port, no call: procedures that need a missing port fail closed rather than falling back to a direct import.
- Completion creation is the `CompletionPort`: turns and title generation ask it for a model and never build gateway deps or import `gateway/internal-model`. Gateway errors reach the turn through the failure helpers it formats with (`gateway/routing/failures`), and title/system-prompt/tool-support reads query the gateway catalogue schema directly (downward, tier 2 → tier 3).
- Worker tools are the `ChatToolsPort` (the workers domain builds the sealed dispatch tools and the Code Mode approval tracking); the Worker selection policy is the `WorkerSelectionPort`. The approval secret and dispatch stay with the workers adapter in the host.
- Lifecycle reactions are outbox jobs, registered producer-side in `chats/deletion.ts`: `chat.deleted` (the ACP close/delete rides its snapshot to the agent-runtime handler; the host wires the adapter until that package extracts) and `telemetry:gc` (observability enqueues are generic job events, never a telemetry import). Member removal stays the pre-existing `workspace.member-removed` job handled in `chats/member-removal.ts`.
- Session-end notifications are the `NotifyPort`: the turn keeps the kind derivation (`sessionNotificationKind` in `chats/turn.ts`, moved from notifications) and the notifications domain only delivers.
- One schema exception, as with the gateway package's `api_keys`: the chats/tools/e2ee/files Drizzle fragments stay in the platform package because the extracted packages' fragments (gateway, agent-runtime, observability) foreign-key into them and platform must not import those packages. This package reads and writes those tables through `platform/db/schema/*` (the one telemetry existence check on chat deletion reads the observability-owned table by name, like the agent-runtime usage reads read Gateway tables).

Every `src/<domain>/` folder has its own `README.md` map, carried over from the server and updated for the package boundary.

## Checks

`bun run --cwd packages/chatroom typecheck` and `bun run --cwd packages/chatroom test` (the pure unit suites that moved with the code: tool/Code Mode/session-tool tests). The host-composition integration suites — `chats.test.ts`, `turn.test.ts`, `tools.test.ts`, `chat-files.test.ts` — stay in `packages/server/src/<domain>/` as test-only folders and run with the server suites against the composed server.
