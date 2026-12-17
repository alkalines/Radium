# Chatroom spec delta

## ADDED Requirements

### Requirement: Skill and AGENTS.md sections append after the invariant orientation

The chat system prompt SHALL keep the invariant orientation first and append merged AGENTS.md, the skills catalog, the CodeMode catalog, and model identity in that order. When the workspace system prompt is disabled, AGENTS.md and catalog sections SHALL still be delivered (as instructions alone, or folded into the `load_skill` description), never silently dropped.

#### Scenario: Catalog survives a disabled system prompt

- **WHEN** the workspace system prompt is disabled and skills are enabled
- **THEN** the model still receives the skill catalog and can load a skill in the first step

#### Scenario: Prefix stays invariant

- **WHEN** two turns of the same chat run with the same model and CodeMode state
- **THEN** everything before the AGENTS.md section is byte-identical between the turns

### Requirement: Nested guidance reaches the next model step once

Chatroom SHALL deliver newly discovered instructions as path-labelled context before the next model step without rewriting the initial prompt. The chat trace SHALL show each newly loaded project-relative path without the body. Guidance SHALL remain sealed at rest and apply only to authorized owner turns for the same Worker, directory and execution target. A path SHALL be delivered once while its entry remains in model-visible history.

#### Scenario: Code Mode discards the read result

- **WHEN** an `execute` call reads two files under the same nested `AGENTS.md` and returns only a count
- **THEN** the next model step receives the guidance once and the trace shows one loaded path

#### Scenario: History no longer includes the guidance

- **WHEN** an instruction entry leaves model-visible history and the agent reads another file in its directory
- **THEN** the next model step receives that guidance again

#### Scenario: Execution context changes

- **WHEN** the Worker, selected directory or execution target changes, or a member continues the chat
- **THEN** prior nested instructions are excluded from active guidance and cannot suppress discovery for a newly authorized target

### Requirement: load_skill is a selectable tool set

A built-in tool set `skills` (default on) SHALL control the `load_skill` tool through the existing workspace-default and per-chat override selection, on tool-capable turns only. Loading a skill name that is disabled, shadowed-out, unknown, or outside the caller's scopes SHALL return a fixed error result, never a neighbouring skill's body.

#### Scenario: Tool set off removes the catalog and the tool

- **WHEN** a chat disables the `skills` tool set
- **THEN** the prompt has no catalog section and the model has no `load_skill` tool

#### Scenario: Inside CodeMode the tool is callable

- **WHEN** CodeMode is enabled and a skill matches the task
- **THEN** the model can load the skill via `tools.load_skill` inside `execute` and via the direct tool when offered

### Requirement: The radium-playground system skill ships built-in

The server SHALL bundle a system skill named `radium-playground` describing the `radium_bash` virtual commands and the `tools.radium.*` CodeMode functions (decisions, extractions, embeddings), available in every workspace catalog subject to workspace disable, and it SHALL NOT claim capabilities the connectors do not have.

#### Scenario: Playground skill loads without a Worker

- **WHEN** a member turn with no Worker loads `radium-playground`
- **THEN** the body is returned from server assets and names only the existing connector operations
