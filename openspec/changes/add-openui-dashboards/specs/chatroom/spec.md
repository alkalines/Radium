# Chatroom spec delta

## ADDED Requirements

### Requirement: Dashboards tool set

A built-in tool set `dashboards`, off by default, SHALL let the chat model create a dashboard, edit one, and read a dashboard's current program. It SHALL follow the workspace default and per-chat override selection, and SHALL run on tool-capable turns only. Only chat managers' turns SHALL create or edit dashboards. A create or edit that fails validation SHALL return the errors to the model in the same turn and save nothing.

#### Scenario: Create from a conversation

- **WHEN** a chat manager with the tool set enabled asks for a dashboard of data their MCP tools can read
- **THEN** the model creates it, and the reply shows a card that links to the dashboard page

#### Scenario: Invalid program

- **WHEN** the model submits a program that uses an unknown component or a write tool as a query
- **THEN** the tool call returns the validation errors and no dashboard or revision is saved

#### Scenario: Member of a shared chat

- **WHEN** a chat member without manage rights runs a turn in a chat with the tool set enabled
- **THEN** the turn cannot create or edit dashboards

### Requirement: Dashboard guidance describes intent and live data

When the Dashboards tool set is enabled, the model guidance SHALL describe:

- the registered components;
- the read-only tools allowed in queries and the tools allowed in mutations;
- that data comes from queries, never from copied values;
- that every visible filter feeds the queries it affects;
- that edits change only the statements that need to change.

#### Scenario: Guidance lists the allowed tools

- **WHEN** a turn with the Dashboards tool set has MCP servers selected
- **THEN** the guidance lists those servers' read-only tools for queries and their other tools for mutations, and lists no Worker tools
