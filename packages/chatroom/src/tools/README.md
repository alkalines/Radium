# tools

Chat tool and MCP selection/resolution, the Code Mode runtime and its interactions, and session (harness) tools. It decides which tools a turn may call and runs them; privileged file/command execution itself belongs to the Worker (`packages/worker`), never here.

## Start here

- **Harness connectors:** `radium.ts` parses literal virtual commands and builds the Code Mode namespace. `runtime.ts` applies tool selection and refreshes chat access before invoking the host-wired Gateway port. `virtual-command.ts` splits the command text; the `dashboards` group is parsed and run in `../dashboards/`.

- **Entry router:** `router.ts` (`toolsRouter` — selection and MCP server management).
- **Service:** `runtime.ts` (`ChatTools` — assembles the tool set for a turn), `resolve.ts`, `selection.ts`, `session-tools.ts`, `code-mode-runtime.ts` (`createCodeMode`), `interactions.ts`, `mcp-servers.ts`, `keys.ts`.

## Allowed upstream imports

- **Allowed:** `chats/{access,audience}`, `dashboards/{turn,requests,servers}` (the Dashboards tool set), `platform/*` (workspaces, secrets, logging, db/schema, ports, trpc, live), `contracts/*`, and the downward gateway catalogue read (`workspaceProviders` in `runtime.ts`).
- **Port, never an import:** a turn's Worker-provided tools (owner turns only) arrive through `ChatToolsPort` (`../deps` — `buildWorkerTools` plus the Code Mode approval tracking), wired by the host to the workers domain; `runtime.ts` assembles them but never imports workers.

## Spec

- [Chatroom spec](../../../../openspec/specs/chatroom/spec.md) (tools/MCP selection); secondary [Worker Backend spec](../../../../openspec/specs/worker-backend/spec.md) for Worker tools.

## Tests

- **Primary:** `tools.test.ts` (stays with the server suites in `packages/server/src/tools/` as a host-composition test); **also:** `aisdk-tools.test.ts`, `code-mode-runtime.test.ts`, `session-tools.test.ts` (pure units, moved with this package).

## Start here, not there

- Start in `runtime.ts` for "why wasn't this tool available/called" and `router.ts` for selection/MCP CRUD; do not start in `code-mode-runtime.ts` — it only executes an already-assembled inventory.
- Do not execute host commands here; a tool that needs the machine goes through the Worker task path (`workers/`), not a local spawn.
