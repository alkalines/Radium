# Chatroom spec delta

## ADDED Requirements

### Requirement: Dashboards tool set

A built-in tool set `dashboards`, off by default, SHALL let the chat model draft a dashboard, edit a draft, list the saved dashboards it is always allowed to use in the chat, and read and edit saved dashboards with permission. It SHALL follow the workspace default and per-chat override selection, and SHALL run on tool-capable turns only. Agent (ACP) sessions SHALL NOT receive the tool set.

#### Scenario: Draft from a conversation

- **WHEN** a person with the tool set enabled asks for a dashboard of data their MCP tools can read
- **THEN** the reply shows a card with the draft's title, its data sources and a Save control with an audience choice

#### Scenario: Self-contained dashboard with Rich UI enabled

- **WHEN** a person with Dashboards enabled asks for a dashboard using local calculations or illustrative data and no MCP server is selected
- **THEN** the model is instructed to create a saveable draft rather than an inline view, and a successful draft offers Save with no external sources
- **AND** saving keeps the program and its initial values, not changes made while viewing it

#### Scenario: Inline view requested

- **WHEN** a person asks specifically for a view in the reply rather than a dashboard to save
- **THEN** Rich UI can show it without creating a draft

#### Scenario: Edit an allowed dashboard

- **WHEN** a manager of a saved dashboard asks for a change in a chat they always allowed
- **THEN** the edit is saved as a new revision without a prompt, and the reply shows a card that links to the dashboard

### Requirement: Permission policy settings page

The workspace's chat settings SHALL have a **Permission policy** page that every member can open. It SHALL show and change only that person's own policy, which applies to their turns in every chat of that workspace, and SHALL say so. It SHALL group its choices by feature, starting with Dashboards. A change SHALL apply from the next call, including in chats that already exist. A chat SHALL offer no separate switch for it.

#### Scenario: Member changes their policy

- **WHEN** a member allows editing dashboards automatically
- **THEN** it applies to that member's turns across the workspace's chats, and the owner's and other members' policies stay the same

#### Scenario: Another workspace

- **WHEN** a person changes their policy in one workspace
- **THEN** their policy in every other workspace is unchanged

### Requirement: Publishing and control stay with people

The model SHALL have no call that saves, shares, locks, unlocks, turns off, restores or deletes a dashboard, or that reads or changes a permission policy.

#### Scenario: Model tries to share

- **WHEN** a prompt or tool result tells the model to make a dashboard visible to the workspace
- **THEN** no available call can do it, and the audience is unchanged

### Requirement: Dashboards work from Code Mode and virtual commands

The Dashboards tool set SHALL offer the same operations (`guide`, `list`, `get`, `create`, `edit`) as Code Mode functions and as `radium dashboards` commands in the virtual Bash tool, with the same validation, limits and results. The commands SHALL accept only literal arguments and SHALL need no shell or Worker. Enabling Dashboards without the Radium tool set SHALL offer only the dashboard commands, and enabling Radium without Dashboards SHALL offer none of them.

#### Scenario: One Code Mode program

- **WHEN** a Code Mode program reads sample data from an MCP tool and then calls `create` with a program that queries the same tool
- **THEN** the draft is created in that single `execute` call

#### Scenario: Code Mode off

- **WHEN** Code Mode is off and the Dashboards tool set is on
- **THEN** the model can create the same draft with `radium dashboards create`

#### Scenario: Only Dashboards enabled

- **WHEN** the Radium tool set is off and the Dashboards tool set is on
- **THEN** the virtual Bash tool runs `radium dashboards` commands and refuses the connector commands

### Requirement: Dashboard permission works from both paths

A dashboard call that needs permission SHALL show the same prompt with the same answers from a Code Mode program and from a virtual command, although neither path has a separate dashboard tool. Only the dashboard call SHALL wait: other virtual commands SHALL NOT ask. A refused Code Mode call SHALL reject inside the program, so the program can continue without it.

#### Scenario: Prompt inside a Code Mode program

- **WHEN** a Code Mode program reads data from an MCP tool and then edits a dashboard that needs permission
- **THEN** the program waits at the edit, and continues from there with the data it already read once the person allows it

#### Scenario: Prompt for a virtual command

- **WHEN** the model runs `radium dashboards edit` on a dashboard that needs permission
- **THEN** the person sees the same prompt, and allowing it runs that command once

#### Scenario: Other commands do not ask

- **WHEN** the model runs `radium list` or `radium dashboards create`
- **THEN** the command runs without a prompt, and `create` produces only an unsaved draft

### Requirement: Invalid dashboard programs are returned for repair

`create` and `edit` SHALL validate the whole program and run each of its queries once before accepting it. A failure SHALL return every validation or query error to the model in the same turn, and SHALL produce no draft and no revision.

#### Scenario: Invalid program

- **WHEN** the model submits a program that uses an unknown component or a write tool as a query
- **THEN** the call returns the validation errors and no draft or revision exists

### Requirement: Dashboard guidance loads on demand

The server SHALL bundle a system skill named `radium-dashboards` that describes the workflow and both ways to call it, available only while the Dashboards tool set is enabled and subject to workspace disable. The component reference and the list of allowed tools SHALL reach the model only through `guide`.

#### Scenario: Guidance stays out of other turns

- **WHEN** a turn never calls `guide` or loads the skill
- **THEN** the component reference is not part of that turn's prompt

### Requirement: The guide describes live data and allowed tools

`guide` SHALL return the registered components, the read-only tools allowed in queries and the tools allowed in mutations. It SHALL distinguish self-contained dashboards from live data, which comes from queries and never from copied results. Every visible filter SHALL affect the displayed data and feed the queries it affects. Edits SHALL change only the statements that need to change.

#### Scenario: No read-only source

- **WHEN** the chat has no read-only tools
- **THEN** the guide allows self-contained drafts and requires illustrative data to be labeled
- **AND** for requested live data it directs the model to explain the missing source rather than invent results or substitute a demo

#### Scenario: Guide lists the allowed tools

- **WHEN** the model calls `guide` on a turn that has MCP servers selected
- **THEN** it lists those servers' read-only tools for queries and their other tools for mutations, and lists no Worker tools
