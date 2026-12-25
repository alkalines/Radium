# Proposal

## Why

A single chat turn is one serial stream: research, implementation, and verification block each other, the user cannot watch or enter an intermediate agent's work, and one model must do every job at one price point. Radium already has per-chat generation leases, resumable streams, sealed history, Worker tools, and Gateway cost rows per chat; a subagent system can reuse all of them by making each subagent a real, enterable chat spawned in the background while the main turn continues.

## What Changes

- Add background subagents: the main LLM spawns a subagent that runs its own chat turn in parallel while the main turn continues, monitors it from a tray in the parent chat, waits for or collects its result, and can cancel it; spawned work survives the parent turn ending.
- Subagents are not a direct tool: they are reachable only through the CodeMode `tools.radium.subagents.*` namespace (inside `execute`) and through `radium_bash` virtual commands (`radium subagent spawn|wait|result|list|cancel`), taught by a Radium built-in system skill (`radium-subagents`) from `add-skill-system`; neither surface appears in the direct tool list.
- Support two roles the spawning model selects: `explore` (read-only Worker reads and discovery, skill loads, web search) and `general` (the full Worker tool set plus CodeMode, with the same per-call owner approvals as a main turn).
- Make every subagent a normal saved chat with its own E2EE key epoch: it appears as a Tab the user can enter to read its reasoning and messages live, go back to the parent Tab, and continue the conversation after the run finishes; subagent chats are hidden from Home lists.
- Add an IRC-style coordination channel for the parent chat: addressed and broadcast messages between main and subagents and among subagents, delivered into each agent's context at its next step boundary and shown in a monitoring panel; subagents have no direct `question` tool — needing the user means sending a `question-request` message to main, and only main may ask the user.
- Select each subagent's model automatically from a workspace pool of user-chosen models using per-model scores (intelligence, coding, and cost-economy on a 0–10 scale, 0.5 steps, owner-editable, cost-economy auto-seeded from catalogue pricing), weighted by role; the spawning model may override with a pool model, and with no pool configured the subagent inherits the parent chat's model.
- Roll subagent usage into the parent chat's cost and token tracker and show a per-subagent breakdown (model, role, steps, cost, unknown/pending state) in the subagent UI; Activity totals already include subagent rows through the copied Project attribution.
- Depth is exactly one in this change: subagent inventories exclude the subagent surfaces, so subagents cannot spawn subagents, and a subagent's background Worker Bash calls remain the existing foreground-per-call sealed tasks inside its own turn.

## Out of Scope

- Nested subagents (subagents spawning subagents), direct subagent tools in the main tool list, and background operating-system processes on the Worker beyond one subagent turn's own tool calls.
- Subagents for ACP chats, member (non-owner) Worker tool use, and any change to the Gateway external `x-parent-session-id` session-affinity behaviour.
- Editing a running subagent's prompt mid-flight other than IRC messages and the existing approval gates; queueing user messages into a running subagent (user messages apply between runs, like a normal chat).

## Capabilities

### New Capabilities

- None. Subagents are chats with parent linkage, owned by the existing chatroom capability, with E2EE, worker, interface, and usage consequences in their owning capabilities.

### Modified Capabilities

- `chatroom`: subagent chats with parent linkage hidden from Home, background spawn/wait/result/list/cancel service reachable only via CodeMode and `radium_bash`, role inventories, model-pool selection, IRC coordination with question-requests, and parent cost rollup reads.
- `e2ee`: a provisional server-spawned chat epoch sealed to a server-generated key with custody wraps to the creator, bound lazily by any client opening the subagent chat.
- `worker-backend`: subagent tool execution under the parent's standing Read grant for explore roles and per-call owner approval for general writes, surfaced in the subagent view.
- `interface-design`: the subagent tray, monitoring/IRC panel, subagent banner with back navigation, and cost breakdown surfaces.
- `telemetry`: parent-chat Activity and cost reads include descendant subagent generations with the parent linkage intact.

## Impact

- Owning packages: `packages/chatroom` (new `chats/subagents.ts` spawn service and turn reuse, `tools/radium.ts` virtual commands, CodeMode namespace wiring in `tools/runtime.ts`, IRC store), `packages/platform` (chats parent linkage, workspace model-pool settings, IRC/message tables), `packages/contracts` (radium subagent operation inputs, provisional inflation of chat-key types), `packages/agent-runtime` (usage rollup), `packages/observability` (Activity reads), `packages/worker` (grant scope verification for descendant reads), and `apps/web` (tray, panel, banner, enterable Tabs).
- Cross-package seams: subagent turns reuse the built-in turn pipeline and Gateway completion port with child-chat capture context; approvals reuse the existing signed-approval flow; live monitoring rides the platform live layer (per-user invalidations), never a new channel; no new process or hosted service.
- Depends on `add-skill-system` for the `radium-subagents` system skill, skill discovery inside subagent turns, and the built-in skill registry; the IRC question-request rule replaces (never adds to) the subagent `question` tool.
