# skills Specification

## Purpose

Skills are reusable instruction packs discovered from three scopes — Radium built-ins bundled with the server, a user's skills on the chat's Worker, and a project's skills in the chat's Worker directory — listed to the model by name and description only and loaded in full on demand, alongside merged user and project `AGENTS.md` guidance.

## Requirements

### Requirement: Skills are discovered from system, user, and project scopes

The system SHALL discover skills in precedence order: project skills in the chat's selected Worker directory, then user skills under the Worker user's home skills directory, then Radium built-in system skills bundled with the server. Worker skills SHALL be discovered only for a workspace owner's turn with a Worker selected; member turns SHALL see system skills only. The same name in a higher-precedence scope SHALL shadow lower-precedence skills of that name.

#### Scenario: Project skill shadows a user skill

- **WHEN** the Worker user home and the project directory both contain a skill named `pdf`
- **THEN** the catalog lists the project `pdf` once and loading `pdf` returns the project body

#### Scenario: Member turn has no Worker skills

- **WHEN** a non-owner member starts a chat with no Worker tools
- **THEN** the catalog contains only built-in system skills and no Worker path is contacted

### Requirement: Skill files follow the Agent Skills standard

A directory is a skill only with a `SKILL.md` carrying a valid `name` matching its directory and a description of at most 1024 characters; optional frontmatter fields and `scripts/`/`references/`/`assets/` resources are accepted. The primary location is `.agents/skills/<name>/`, with `.claude/skills/` as compatibility fallback. Invalid skills SHALL be skipped without failing the turn.

#### Scenario: Invalid skill is skipped

- **WHEN** a discovered directory's `SKILL.md` has a `name` that does not match its directory
- **THEN** that skill is absent from the catalog and the turn proceeds normally

#### Scenario: Name rules are enforced

- **WHEN** a skill name exceeds 64 characters, has uppercase or consecutive hyphens, or the description is empty
- **THEN** the skill is skipped as invalid

#### Scenario: Compatibility location fills a gap

- **WHEN** only `.claude/skills/<name>/SKILL.md` exists for a name with no `.agents/skills` entry
- **THEN** the skill is discovered from the compatibility location

#### Scenario: Both user locations are supported

- **WHEN** the Worker has skills under `~/.agents/skills` and `~/.config/agents/skills`
- **THEN** the user catalog includes both locations, preferring `~/.agents/skills` for duplicate names and using `~/.claude/skills` last

#### Scenario: Install preserves existing skills

- **WHEN** an approved installation conflicts with a skill already present in the target scope
- **THEN** the Worker reports a conflict and leaves the existing skill intact

### Requirement: The catalog uses progressive disclosure

At turn start the system prompt SHALL list only each available skill's name and description (plus scope), never skill bodies, and the full `SKILL.md` body SHALL enter context only when the model loads the skill. The catalog order SHALL be stable for a given chat, Worker, and directory so the invariant prompt prefix stays cacheable.

#### Scenario: Body is absent until loaded

- **WHEN** a turn starts with three available skills and the model loads none
- **THEN** no skill body appears in the model's context in any step of the turn

#### Scenario: Load returns body, directory, and resources

- **WHEN** the model loads a skill by name
- **THEN** the tool result contains the frontmatter-stripped body, the skill directory, and the enumerated relative paths of its `scripts/`, `references/`, and `assets/` resources without their contents

### Requirement: Skill resources are read on demand and confined

Reading a skill resource SHALL be bounded (single file, size-capped like other Worker reads) and confined to the skill's own directory: relative paths with traversal, absolute paths, and symlinks resolving outside the skill directory are rejected. Executing a skill script is possible only through the existing approval-gated Worker Bash path, never through the skill tool itself.

#### Scenario: Traversal is rejected

- **WHEN** the model asks a skill resource read for `../other-secret.txt`
- **THEN** the read fails with a fixed error and no file content is returned

#### Scenario: Symlink escape is rejected

- **WHEN** a skill resource is a symlink resolving outside the skill directory
- **THEN** the read fails and the skill body remains loadable

### Requirement: User and project AGENTS.md are merged into the prompt

At the start of an owner turn with a selected Worker and valid Read grant, the system SHALL read the user `AGENTS.md` (first non-empty of `~/.agents/AGENTS.md`, then `~/.codex/AGENTS.md`) and the project directory's `AGENTS.md`, and SHALL append them in user-then-project order under a combined byte cap, without deduplication or rewriting. A missing, empty, or unreadable file contributes nothing and never fails the turn. Without authorized Worker access, no `AGENTS.md` content is injected.

#### Scenario: Project guidance follows user guidance

- **WHEN** both the user and project `AGENTS.md` exist and are non-empty
- **THEN** the prompt contains the user file first and the project file second, under one combined cap

#### Scenario: Offline Worker injects nothing

- **WHEN** the selected Worker cannot be reached at turn start
- **THEN** the turn proceeds with system skills only and no AGENTS.md section

### Requirement: Nested AGENTS.md follows the file being read

The system SHALL discover nested `AGENTS.md` guidance only after a successful Worker file read, starting in the file's directory and proceeding nearest-first up to but excluding the selected directory. It SHALL NOT scan descendants at turn start, include sibling directories, or require the model to invoke `load_skill`.

#### Scenario: A read activates only the relevant directories

- **WHEN** the selected directory contains `AGENTS.md`, `packages/AGENTS.md`, `packages/server/AGENTS.md` and `apps/web/AGENTS.md`, and the agent first reads `packages/server/src/app.ts`
- **THEN** only the root guidance is present initially and the next model step receives `packages/server/AGENTS.md` followed by `packages/AGENTS.md`, without repeating the root or loading web guidance

### Requirement: Skills can be installed from skills.sh sources onto Workers

A workspace owner SHALL be able to install a skill by skills.sh source (GitHub shorthand or URL, optional tag/commit pin and specific skill name) onto one or more selected Workers, at user scope or at project scope for a chosen Project folder. Installation SHALL execute on each target Worker under per-call owner approval and SHALL report per-Worker success or failure without rolling back Workers that succeeded. The server SHALL never fetch, execute, or store skill code itself.

#### Scenario: Multi-Worker install reports per-Worker results

- **WHEN** an owner installs one skill onto two Workers and one Worker is offline
- **THEN** the result lists the online Worker as installed and the offline Worker as failed, and the installed skill appears in that Worker's next catalog

#### Scenario: Install needs owner approval

- **WHEN** a non-owner attempts an install, or the approval is declined
- **THEN** no Worker is contacted for execution and nothing is installed

### Requirement: Skills can be disabled per workspace

A workspace owner SHALL be able to disable a discovered skill (by scope and name) for the workspace; a disabled skill SHALL be absent from every catalog in that workspace and loading it SHALL fail, while the files on the Worker remain untouched. Members SHALL see workspace-disabled state but SHALL NOT change it.

#### Scenario: Disabled skill disappears from chats

- **WHEN** an owner disables a user skill and a new turn starts in that workspace
- **THEN** the catalog omits the skill and a load attempt returns a not-available error

### Requirement: Trashing a skill is reversible and never a hard delete

A workspace owner SHALL be able to trash an installed Worker skill, which SHALL move its directory into a Worker-side trash location for that scope (single trash action requiring owner approval), exclude it from discovery, and allow restoring it to its original location. Trashing SHALL NOT permanently delete skill files, and SHALL fail without side effects when the Worker is unreachable.

#### Scenario: Trashed skill can be restored

- **WHEN** an owner trashes a project skill then restores it
- **THEN** the skill is absent from discovery while trashed and present again after restore, with identical content

#### Scenario: Trash of a missing skill fails cleanly

- **WHEN** an owner trashes a skill that no longer exists on the Worker
- **THEN** the action reports failure and no other skill is moved
