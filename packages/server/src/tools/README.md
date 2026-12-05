# tools

Chat tool and MCP selection/resolution, the Code Mode runtime and its interactions, and session (harness) tools. It decides which tools a turn may call and runs them; privileged file/command execution itself belongs to the Worker (`packages/worker`), never here.

## Start here

- **Entry router:** `router.ts` (`toolsRouter` — selection and MCP server management).
- **Service:** `runtime.ts` (`ChatTools` — assembles the tool set for a turn), `resolve.ts`, `selection.ts`, `session-tools.ts`, `code-mode-runtime.ts` (`createCodeMode`), `interactions.ts`, `mcp-servers.ts`, `keys.ts`.

## Allowed upstream imports

- **Allowed (tier 3 → tiers 0–3):** `chats/{access,audience}`, `workspaces`, `secrets`, `logging/server`, `db`, `ports`, `trpc`, `live`.
- **Allowlisted exception:** `workers/chat-tools` from `runtime.ts` — a turn's Worker-provided tools (owner turns only) are part of the assembled set; removed/re-homed by the `extract-agent-runtime-package` change recorded in the boundary-maps design.

## Spec

- [Chatroom spec](../../../../openspec/specs/chatroom/spec.md) (tools/MCP selection); secondary [Worker Backend spec](../../../../openspec/specs/worker-backend/spec.md) for Worker tools.

## Tests

- **Primary:** `tools.test.ts`; **also:** `aisdk-tools.test.ts`, `code-mode-runtime.test.ts`, `session-tools.test.ts`.

## Start here, not there

- Start in `runtime.ts` for "why wasn't this tool available/called" and `router.ts` for selection/MCP CRUD; do not start in `code-mode-runtime.ts` — it only executes an already-assembled inventory.
- Do not execute host commands here; a tool that needs the machine goes through the Worker task path (`workers/`), not a local spawn.
