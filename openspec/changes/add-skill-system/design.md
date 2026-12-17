# Design

## Context and seams

The turn builds its prompt in `packages/chatroom/src/chats/system-prompt.ts` (`chatSystemPrompt` + `resolveSystemPrompt`) and its tools in `packages/chatroom/src/tools/runtime.ts` (`buildChatTools`), both called from `chats/turn.ts` before `streamText`. The invariant orientation prefix exists so providers can cache it; everything per-chat must append after it. Worker file access today is single-file sealed `read` under the selected directory with a standing owner Read grant, plus per-call-signed Edit/Create/Bash; there is no directory listing, which is why discovery needs its own sealed read-class operations rather than a model-visible `list` tool.

## Architecture

Dependency direction follows the existing tiers: `contracts` gains the sealed task kinds and the `skills` tool-set registry entry; `platform` gains workspace skill-disable storage; `chatroom` owns the resolver, prompt sections, `load_skill` tool, bundled system skills, and Settings procedures' domain logic; `agent-runtime` implements the Worker skill port (discovery, reads, install, trash) over the existing sealed dispatch; `packages/worker` executes the new task kinds; `apps/web` renders the Settings surface. Chatroom reaches Worker and system sources only through a new `SkillSourcePort` in `packages/chatroom/src/deps.ts`, wired by the host's `createServices` beside `ChatToolsPort`, so chatroom never imports agent-runtime or platform internals beyond platform ports.

## Discovery and loading

Discovery returns `{name, description, scope, sourceId, resources[]}` entries with no bodies. Sources, in precedence order: project (selected directory, `.agents/skills` then `.claude/skills`), user (`~/.agents/skills` then `~/.claude/skills` on the selected Worker), system (bundled assets under `packages/chatroom/src/skills/built-in/<name>/SKILL.md`). The agent-runtime port performs project/user discovery as sealed Worker tasks (below) in parallel and merges with first-wins by name; system entries are read from server assets with the same frontmatter parser. `load_skill({name, resource?})` resolves the winning entry: without `resource` it returns the stripped body plus `skillDirectory` and the resource inventory; with a skill-relative `resource` path it returns that single file's content, bounded (128 KiB stored envelope precedent; body and resource reads share the sealed-read bounds). `allowed-tools` frontmatter is parsed and surfaced in the load result as advisory text only in this change; enforcement is not added because tool approval already gates execution.

Discovery happens at turn start (before `buildChatTools`) with a short bounded wait; any source that fails, times out, or is unauthorised degrades to absent rather than failing the turn, matching the offline-Worker precedent for tool availability. Results are not cached across turns in v1: skill files may change on the Worker between turns, and a catalog read is two small sealed calls.

## AGENTS.md merging

The same discovery call returns capped AGENTS.md contents discovered Worker-side: user file = first non-empty of `~/.agents/AGENTS.md`, `~/.codex/AGENTS.md` (override-suffixed variants and the OpenCode config location are deliberately not read in v1; they are tool-specific and unverified as cross-tool locations), then the selected directory's `AGENTS.md`. The resolver concatenates user then project with a 32 KiB combined cap (Codex `project_doc_max_bytes` precedent), truncating the project file first so user guidance is never silently dropped. Sections are appended after the orientation: AGENTS.md, then catalog, then CodeMode catalog, then model identity. When `resolveSystemPrompt` returns null (workspace prompt disabled), AGENTS.md and catalog sections still become `instructions` (or fold into the `load_skill` description when the CodeMode catalog-in-description path is active), preserving today's disabled-prompt semantics for the orientation only.

## Nested instructions after a read

The Worker walks from the successfully read file's resolved parent to just below the selected directory in the same execution environment. It checks only `AGENTS.md` at each level, applying the read grant and realpath confinement. Return relative paths and bounded text as separate metadata in the sealed read receipt. Reserve the requested file's result first and limit guidance to the remaining envelope space. Discovery failures leave the original result intact. This avoids a recursive scan and a second Worker round trip. Directory listing and pre-edit interception are outside this change.

Agent-runtime forwards the metadata through the existing chat tools port before returning the file result to direct callers or Code Mode. Chatroom collects guidance independently of JavaScript return values, deduplicates concurrent reads by source path and limits new text to 32 KiB per turn, separate from the initial prompt cap. Append path-labelled entries before the next model request and emit a relative-path-only trace for entries delivered. Keep the initial orientation and catalog stable.

Use sealed chat history rather than a server-side instruction cache. Rebuild the seen set from entries still visible to the model for the current authorized owner, Worker, directory and execution target. Drop stale guidance on scope changes or lost access. Once history drops an entry, the next relevant read can supply it again. Treat replayed text as project guidance, never as authority to grant tools or bypass approvals.

## Worker protocol

New sealed task kinds in `packages/contracts/src/worker/tasks.ts`, all carrying the existing `{workspaceId, chatId, workerId, directory}` envelope and AAD: `discover_skills` (read-class, standing grant, directory = selected directory; the Worker additionally reads its own home skill roots — the grant statement gains a `skillScopes` allowance so home-root reads are owner-authorised, not Worker-discretionary), `read_skill_resource` (read-class, confined to one skill directory), `install_skill` (mutation, per-call owner approval; fixed argv built server-side: `npx --yes skills add <source> [--skill <name>] -a <universal-agent> [-g] -y`, own 120 s timeout and 32 KiB output bound distinct from Bash's 30 s), `trash_skill`/`restore_skill` (mutation, approval; moves between `<scope-root>/.radium-trash/<name>.<timestamp>` and back). Symlinks are followed only when the resolved realpath stays inside an allowed root; skills.sh symlink farms into other agents' directories therefore work only with `--copy` installs, which the installer always uses for the Radium target. Install sets no telemetry-disabling env by Radium fiat: the user explicitly invoked a skills.sh source from the confirmation dialog (which names source, skill, scope, and Workers), and Radium itself sends no telemetry; whether to pass `DISABLE_TELEMETRY=1` (which also skips skills.sh audits) is recorded below as a spike decision, not silently defaulted.

## Storage

One new platform table `workspace_skill_states(workspace_id, scope, name, worker_id NULL, enabled, updated_at, updated_by_user_id)` with a unique partial-index shape per scope/worker combination; `NULL worker_id` means disabled on every Worker. System-skill disables use `scope='system', worker_id=NULL`. Discovery catalogs are per-turn only. No plaintext skill or instruction content is stored at rest. Migration via the owning package's schema fragment plus `db:generate`.

## Settings UI

Workspace Settings gains a Skills group list (matching the existing Group/Row primitives): per selected Worker, discovered skills with scope tag and enable/disable switch (owner-only writes); an Install action (source text, optional skill name, scope toggle user/project, Project folder when project scope, Worker multi-select, explicit confirmation naming exactly what will be installed where); Trash and Restore actions with confirmation. Members see the list read-only. The surface never renders skill bodies beyond name/description.

## Alternatives rejected

Provider-hosted `uploadSkill` was rejected: only Anthropic/OpenAI support it, it uploads user files to third parties, and Radium must behave identically across Gateway providers. Server-side install/fetch was rejected: it makes the server download and store executable-adjacent content, against the standing precedent that the server never downloads binaries and the Worker executes host work. Reading arbitrary home files for user skills was rejected in favour of the named skill/AGENTS.md roots under the signed grant.

## Preservation and verification

Existing prompt tests assert the orientation prefix is unchanged when no Worker/AGENTS/skills apply; tool-selection tests gain the new set's default-on and override behaviour. Worker tests cover confinement, symlink escape, grant scope, and install argv construction without network (fake skills CLI). Integration tests against real Postgres/Valkey cover disable persistence and owner-only writes; Worker transport tests cover discovery/install/trash round-trips. Open spikes for apply: exact skills CLI agent id/flags for the universal `.agents/skills` target and its non-interactive audit behaviour, and whether discovery latency at turn start needs the parallel-with-title-generation overlap.

## Risks

Skill and AGENTS.md text is prompt injection surface; the trust model treats workspace-owner-configured Worker files like the workspace system prompt and MCP server descriptions — owner-authorised, visible to the turn, never a privilege escalation because tool execution approvals are unchanged. A hostile project directory can at most steer its owner's own agent, which is already true of `worker_bash`.
