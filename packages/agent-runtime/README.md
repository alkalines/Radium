# agent-runtime

The machine-runtime backend, extracted from `packages/server` by the `extract-agent-runtime-package` change: Worker identity, enrollment/pairing, machine authentication, sealed task dispatch and the per-Worker downlink (`workers/`), Agent Client Protocol sessions, commands, interactions and sequenced frames (`acp/`), and ACP/local usage with pricing (`usage/`). It is used as `agent-runtime/...`; it depends on `platform`, `contracts`, the chatroom package's access API, and downward gateway reads (`gateway/keys`, `gateway/db/schema/gateway`) — never on `packages/server`, telemetry, or notifications code. The host composition root (`packages/server/src/http/services.ts`) wires it in as plain router constants and deep-module imports; there is no per-process service object to bind, because the package has no HTTP surface of its own.

## Exports

- `.` (`src/index.ts`) — the mount surface: `workersRouter` (browser `workers.*`), `workerRouter` (machine `worker.*`, including the nested ACP machine router and local-usage procedures, assembled in `workers/router.ts`), `acpRouter` (browser `acp.*`), `agentUsageProcedures` (spread into the host's `usage.*` assembly), `workerKeyProcedures` (mounted by the host into the flat `e2ee.*` router), `createAcpChatPort` and `createChatDeletedHandler` (host adapters for chatroom's `AcpChatPort` and the `chat.deleted` outbox job).
- `./workers/*`, `./acp/*`, `./usage/*` — deep modules (issuer, sockets, downlink, selection, chat tools, key admission for the host's ports; ACP agents/sessions/commands/interactions/frames; usage recording, local upload, pricing jobs).
- `./db/schema` — this package's Drizzle fragments (`workers` enrollments/keys/tasks, `acp`, `usage`). The host aggregates them with the platform fragments (`packages/server/src/db/schema/index.ts`) for the one migration history.

## Boundaries

- Chatroom is a lower layer: this package imports its access API package-to-package (`chatroom/chats/access`, `audience`, `keys`, `router`, `sealing`, `deletion`); chatroom never imports this package — lifecycle reactions ride the `chat.deleted` outbox job, whose handler factory (`acp/chat-deleted.ts`) the host registers.
- The gateway routable set is a read port, not an import: `worker.acp.gatewayModels` reads `ctx.routableModelList` (platform context), which the host adapts from the gateway package's `listRoutableModels` in `http/services.ts`. Notification delivery is likewise the `ctx.notifyBestEffort` port (announced by job); this package never imports the notifications domain.
- Machine authentication is unchanged by the extraction: `workerProcedure` re-verifies the Worker against current rows on every call (`workers/procedures.ts` + `issuer.ts`), and socket close on revocation/expiry stays in `workers/sockets.ts`, tracked by the host's `/api/ws`.
- One schema exception, as with the gateway package's `api_keys` and the chatroom package's chats fragment: the `workers` identity table and `project_folders` stay in the platform fragment (`platform/db/schema/workers`) because platform fragments (`chats.worker_id`, `api_keys.worker_id`) and the platform Projects router FK into them — moving them wholesale would make platform import this package. This package's fragment imports that table, so host aggregation sees one definition and one migration history.

Every `src/<domain>/` folder has its own `README.md` map, carried over from the server and updated for the package boundary.

## Checks

`bun run --cwd packages/agent-runtime typecheck` and `bun run --cwd packages/agent-runtime test` (the pure unit suite that moved with the code: `usage/models.test.ts`). The host-composition integration suites — `workers.test.ts`, `acp.test.ts`, `usage.test.ts`, `activity.test.ts` — stay in `packages/server/src/<domain>/` as test-only folders and run with the server suites against the composed server.
