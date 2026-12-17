# Chatroom spec delta

## ADDED Requirements

### Requirement: Subagents spawn in the background as child chats

The main LLM SHALL spawn background subagents running their own chat turns in parallel, via only CodeMode `tools.radium.subagents.*` and `radium_bash` virtual commands; no subagent function SHALL appear in the direct tool list. Spawn SHALL return ids immediately, ending the parent turn SHALL NOT cancel a subagent, active subagents SHALL be bounded by the owner's configurable concurrency setting (default 8), and depth SHALL be exactly one (no ACP, no nesting).

#### Scenario: Spawn returns while the subagent runs

- **WHEN** the main model spawns an explore subagent mid-turn
- **THEN** the spawn result returns at once, the main turn continues its next step, and the subagent's stream progresses independently

#### Scenario: Parent turn ends, subagent continues

- **WHEN** the main turn finishes before a spawned subagent
- **THEN** the subagent keeps running and its completion is surfaced in the parent chat on next load

#### Scenario: Owner-configured concurrency bounds spawning

- **WHEN** the workspace concurrency setting is lowered below the number of currently active subagents
- **THEN** running subagents continue, but new spawns fail with a fixed limit error until slots free up

#### Scenario: No direct tool and no nesting

- **WHEN** the model inspects its direct tools, or a subagent inspects its CodeMode inventory
- **THEN** no spawn function is offered directly and the subagent inventory has no subagents namespace

### Requirement: Roles select the subagent tool inventory

A spawn SHALL name role `explore` or `general`, chosen by the spawning model. An explore subagent SHALL receive only read-only capabilities (Worker reads and discovery, skill loading, web search when enabled, CodeMode over that read-only set) and SHALL NOT receive write, edit, create, bash, or image tools. A general subagent SHALL receive the parent chat's Worker tools and CodeMode under the same approval rules as a main turn, minus the subagent surfaces and minus the `question` tool.

#### Scenario: Explore cannot write

- **WHEN** an explore subagent attempts an edit or bash call
- **THEN** no such tool exists in its inventory and the attempt is impossible rather than refused at execution

#### Scenario: General keeps parent Worker target

- **WHEN** a general subagent is spawned from a chat with a selected Worker and sandbox target
- **THEN** its Worker calls execute on the same Worker, directory, and target as the parent chat

### Requirement: Wait, result, list, and cancel semantics

`wait` SHALL block until the named subagents finish or the caller's timeout/abort, then return bounded result text with status and cost-so-far; `result` SHALL return a non-blocking snapshot; `list` SHALL list active and recent subagents of the parent chat; `cancel` SHALL abort a subagent and mark it cancelled. A wait timeout SHALL return a snapshot, not an error.

#### Scenario: Wait collects a finished result

- **WHEN** the main model waits on a completed subagent
- **THEN** the tool result contains the subagent's final assistant text and its usage totals

#### Scenario: Cancel stops work

- **WHEN** the main model or the user cancels a running subagent
- **THEN** its generation aborts, sealed partial output is saved, and later waits report `cancelled`

### Requirement: Subagent model selection uses the workspace pool and scores

Owners SHALL configure a pool of routable chat models with optional scores for intelligence, coding, and cost-economy (0–10 in 0.5 steps; cost auto-seeded from catalogue pricing, the others neutral while unrated). Selection SHALL honour an explicit in-pool model argument, else pick the best role-weighted scorer with deterministic tie-breaks, else with an empty pool inherit the parent chat's model. Out-of-pool arguments SHALL be ignored and reported in the result.

#### Scenario: No pool inherits the chat model

- **WHEN** no pool is configured and a subagent spawns
- **THEN** the subagent runs on the parent turn's model

#### Scenario: Role-weighted pick honours scores

- **WHEN** the pool contains a cheap weak model and a costly strong model with owner scores set
- **THEN** an explore spawn picks by explore weights and a general spawn picks by general weights, deterministically for the same inputs

#### Scenario: Scores are owner-editable only

- **WHEN** a non-owner attempts to change pool membership or scores
- **THEN** the write is refused

### Requirement: Subagent chats are saved, enterable, and hidden from Home

Every subagent SHALL be a normal chat row linked to its parent (parent chat, spawn tool call, role, resolved model) with copied workspace, Project, scope, audience, Worker selection, and tool selections, hidden from Home lists and excluded from recents. The user SHALL be able to open it as a Tab, watch its stream and reasoning live, navigate back to the parent Tab, and send it a message between runs, which SHALL continue on the subagent's own model and role prompt.

#### Scenario: Entering a subagent shows its thinking

- **WHEN** the user opens a running subagent from the parent tray
- **THEN** the child Tab streams its reasoning and tool steps like a main chat while the parent Tab keeps running hidden

#### Scenario: Follow-up message continues the subagent

- **WHEN** the user sends a message to a finished subagent chat
- **THEN** a new turn runs in that chat on its resolved model with its role inventory

### Requirement: Agents coordinate over an IRC channel; subagents never ask the user

Each parent chat with subagents SHALL have an IRC coordination channel for addressed and broadcast messages among main and subagents, sent only via the subagents surfaces. Unread messages SHALL be injected at the agent's next step boundary and marked read once injected; messages arriving after a turn ends persist to the next turn. Subagents SHALL have no `question` tool: needing the user means a `question-request` to main, and only main may ask the user.

#### Scenario: Broadcast reaches running subagents

- **WHEN** main broadcasts "stop checking X, Y is the target" while two subagents run
- **THEN** each subagent receives it at its next step boundary and the panel shows one message with both deliveries

#### Scenario: Subagent question-request routes through main

- **WHEN** a subagent sends a question-request to main
- **THEN** main receives it in context, the question tool exists only in main's inventory, and the subagent receives main's relayed answer over IRC

#### Scenario: Message to a finished subagent waits for its next run

- **WHEN** main messages a completed subagent and the user later continues that chat
- **THEN** the message is injected at the first step of the new run and marked read

### Requirement: The radium-subagents system skill teaches the surfaces

The server SHALL bundle a system skill `radium-subagents` (from `add-skill-system`'s registry) documenting when to spawn explore versus general subagents, writing self-contained tasks, parallel spawning, wait/result discipline, IRC etiquette including question-requests, and cost awareness; the skill SHALL be present in catalogs exactly when subagent surfaces are available to the turn (including inside CodeMode-only availability) and absent otherwise.

#### Scenario: Skill appears only with the surfaces

- **WHEN** a turn has no Worker and no subagent-capable tooling
- **THEN** `radium-subagents` is absent from the catalog

#### Scenario: Skill loads before first spawn

- **WHEN** the model loads `radium-subagents`
- **THEN** the body names only the CodeMode functions and virtual commands that the current turn actually received
