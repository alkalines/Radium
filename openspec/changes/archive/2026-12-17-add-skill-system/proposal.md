# Proposal

## Why

Radium chats today get only a fixed orientation, an optional workspace system prompt, and the CodeMode catalog; there is no way for users to give the model reusable, on-demand instructions without bloating every prompt, and no product support at all for `AGENTS.md` files that every other coding agent reads. Skills and `AGENTS.md` are the emerging cross-tool standard (`.agents/skills/*/SKILL.md`, agentskills.io), so Radium should read the same files users already keep for their other agents, from the same Worker machines, instead of inventing a Radium-only format.

## What Changes

- Add a skill system following the AI SDK cookbook progressive-disclosure pattern: at turn start the server discovers only each skill's `name` and `description` and lists them in the system prompt, and a new `load_skill` tool returns the full `SKILL.md` body (plus its directory and resource list) only when the model activates it.
- Support three skill scopes with project-over-user-over-system precedence by name: Radium built-ins, user skills in both `~/.agents/skills` and `~/.config/agents/skills` on the Worker, and project skills in the selected directory.
- Support the general Agent Skills standard: `SKILL.md` frontmatter (`name`, `description`, optional `license`, `compatibility`, `metadata`, `allowed-tools`), optional `scripts/`, `references/`, and `assets/` directories read on demand through the same tool, and `.claude/skills/` locations as a compatibility fallback where no `.agents/skills` skill of the same name exists.
- Add `AGENTS.md` injection: a chat turn merges the Worker user's `~/.agents/AGENTS.md` (first non-empty location wins per directory, including `~/.codex/AGENTS.md` as fallback) followed by the project directory's `AGENTS.md`, concatenated in that order with a combined byte cap, appended after the invariant orientation so prompt-prefix caching is preserved.
- Load nested `AGENTS.md` files automatically after successful Worker file reads, including reads inside Code Mode. Only instructions along the read path enter the next model step, nearest first. Show each newly loaded relative path in the chat trace. This keeps unrelated guidance out of context without scanning the project or changing the initial prompt.
- Add skill management in workspace Settings: list discovered skills per Worker (name, description, scope, state), install a skill from skills.sh sources (`npx skills add` semantics: GitHub shorthand, URLs, tags/commits) onto one or more selected Workers user-wide or project-wide, disable a skill per workspace, and trash a skill (move to a Worker-side trash directory, restorable, never a hard delete from this UI).
- Let owners manage skills without opening a chat. Settings requests only catalog and trash metadata under short-lived owner permission, with separate approval for each mutation on each Worker.
- Ship the first built-in system skill, `radium-playground`, teaching the model the existing `radium_bash` virtual commands and the `tools.radium.*` CodeMode namespace (decisions, extractions, embeddings), proving the mechanism before subagents depend on it.
- Add a selectable built-in tool set `skills` (default on, per workspace defaults with per-chat override, following the existing tool-set registry) governing `load_skill`; when the set is off, no catalog is injected and no skill content is loaded.

## Out of Scope

- Server-side fetching or storage of skill files: installs execute on the selected Worker, never on the server, and the server never downloads skill code or binaries.
- Provider-hosted skill uploads (`ai` `uploadSkill` to Anthropic/OpenAI containers): the catalog must work identically for every Gateway-routed model, including OpenAI-compatible endpoints with no provider skill support.
- Editing skill contents in the web UI, skill versioning beyond what skills.sh pins, and executing skill `scripts/` other than through the already approval-gated Worker Bash path.
- The subagent system skill content; `add-subagents` ships its own system skill once the mechanism here exists.

## Capabilities

### New Capabilities

- `skills`: skill discovery, catalog injection, on-demand loading, `AGENTS.md` merging, and skill lifecycle (install, disable, trash) across system, Worker-user, and Project scopes.

### Modified Capabilities

- `chatroom`: the initial prompt gains AGENTS.md and skills-catalog sections after the orientation prefix, sealed history carries nested guidance and its trace, and a new selectable `skills` tool set exposes `load_skill`.
- `worker-backend`: sealed, bounded Worker operations for skill discovery, skill resource reads, AGENTS.md reads, skill installation, and trashing, confined to skill roots and the selected directory.

## Impact

- Owning packages: `packages/chatroom` (prompt assembly in `chats/system-prompt.ts` and `chats/turn.ts`, tool assembly in `tools/runtime.ts`, new `chats/skills.ts` resolver), `packages/contracts` (tool-set registry entry, sealed task kinds), `packages/agent-runtime` (Worker-side skill procedures via the existing `ChatToolsPort`), `packages/worker` (confined discovery/read/install/trash execution), `packages/platform` (workspace skill-disable settings), and `apps/web` (Settings skills surface).
- Cross-package seams: chat discovery and loads use the standing Read grant. Settings uses the same sealed Worker transport with separate workspace authorization and no chat receipts. Neither path stores plaintext skill or AGENTS.md content at rest.
- Built-in system skill content is bundled server assets; the first skill documents the existing playground connectors and changes no Gateway behavior.
