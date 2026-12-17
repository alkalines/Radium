# Chatroom spec delta

## ADDED Requirements

### Requirement: Generative UI is a same-turn tool, not a second generation

When the `openui` tool set is enabled (default off, workspace default with per-chat override), tool-capable turns SHALL offer a `render_ui` tool whose input is a single OpenUI Lang program, and SHALL append the Radium component library prompt to the system prompt. The program SHALL be authored by the turn's model in the turn's single generation; no auxiliary LLM call, converter model setting, or additional Gateway generation SHALL be introduced by this tool.

#### Scenario: Enabled set offers the tool and the library prompt

- **WHEN** a tool-capable turn runs with `openui` enabled
- **THEN** the model sees `render_ui` and a prompt section naming only the supported components, functions, and actions

#### Scenario: Disabled set is invisible

- **WHEN** a chat disables the `openui` tool set
- **THEN** neither the tool nor the library prompt section is offered and replies are plain Markdown as today

### Requirement: Programs are validated before acceptance and never executed server-side

The server SHALL parse the submitted program with the OpenUI Lang parser and SHALL reject (as a normal tool error result the model can correct) programs over the size bound, programs using unknown components or functions, and programs using any action outside the allowlist (`@ToAssistant`, `@Set`, `@Reset`). Accepted programs SHALL NOT be executed, fetched from the network, or transformed into HTML or code on the server at any point.

#### Scenario: Unknown component is a correctable error

- **WHEN** the model submits a program using an unregistered component
- **THEN** the tool result reports the component name and the model can resubmit within the same turn

#### Scenario: Disallowed action is rejected

- **WHEN** a program uses `@OpenUrl`, `Query(...)`, or `Mutation(...)`
- **THEN** the tool call fails validation and nothing is fetched or executed

### Requirement: Programs persist as sealed tool parts

An accepted program SHALL be stored exactly as submitted in the assistant message's tool part and sealed with the reply like all other content; history loading, fork, and revert SHALL round-trip the program without loss. The program text SHALL NOT be re-emitted as assistant prose.

#### Scenario: History re-renders from the stored program

- **WHEN** a conversation containing a program is reloaded
- **THEN** the same program is rendered from the sealed tool part and no copy of it appears as message text

### Requirement: Waiting forms return structured answers in the same turn

When `render_ui` is called with `wait: true` and the program contains a submittable form, the tool call SHALL remain pending as an interactive form against the chat (resumable from any Tab), and submitting it SHALL resolve the call with the structured field values so the model continues in the same turn. Expiry or abort SHALL resolve a typed no-answer result and SHALL NOT also emit a user message; display programs never block.

#### Scenario: Form answer continues the same turn

- **WHEN** the user submits a waiting form with a chosen option and a note
- **THEN** the tool result carries both values to the model and its next step acts on them without a new user turn

#### Scenario: Unanswered waiting form times out cleanly

- **WHEN** a waiting form expires unanswered
- **THEN** the model receives a no-answer tool result, no user message is fabricated, and the turn continues in prose

#### Scenario: Display components never wait

- **WHEN** a program without a form is rendered with or without user interaction
- **THEN** no tool call is held open and `@ToAssistant` remains the only path back to the model

### Requirement: Any future auxiliary generation is Gateway-accounted like titles

If a later variant generates or converts a program with a separate model call, that call SHALL go through the Gateway completion port under the chat's capture context, SHALL select its model from a workspace setting validated for routability and catalogue type with title-style fallbacks, SHALL record usage on the chat's Gateway rows, and SHALL never store plaintext prompts outside the sealed reply.

#### Scenario: Auxiliary call is attributed

- **WHEN** an auxiliary UI generation settles
- **THEN** its tokens and estimated cost appear on the same chat's usage exactly like a title generation
