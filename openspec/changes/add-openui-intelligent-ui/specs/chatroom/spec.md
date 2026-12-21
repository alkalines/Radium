# Chatroom spec delta

## ADDED Requirements

### Requirement: Optional inline assistant responses

OpenUI SHALL default off and respect workspace defaults and chat overrides. When enabled, the turn model MAY interleave Markdown with complete fenced `openui-lang` programs even without tool support. Rendering SHALL require no extra generation and expose no rendering tool directly or through Code Mode.

#### Scenario: Enabled reply

- **WHEN** OpenUI is selected
- **THEN** the model receives instructions for the registered components, allowed actions and optional fenced responses and can still answer in Markdown alone

#### Scenario: Disabled reply

- **WHEN** the chat disables OpenUI
- **THEN** the prompt omits OpenUI guidance and new replies display fences as ordinary Markdown

#### Scenario: Model receives the supported library

- **WHEN** OpenUI is enabled for a response
- **THEN** guidance describes the same layouts, charts, tables, controls and follow-up actions the client can render, with complete examples and no remote resource or tool actions

### Requirement: Validate and preserve inline programs

The server SHALL validate finished programs without executing them. Programs over 32 KiB, incomplete blocks, unknown components or functions and actions outside `@ToAssistant`, `@Set` and `@Reset` SHALL remain inert. Chatroom SHALL preserve the original assistant text and rendering eligibility through sealed history, fork and revert.

#### Scenario: History preserves a mixed response

- **WHEN** a user reopens a reply containing prose, a valid program and an invalid program
- **THEN** the valid program renders in place, the invalid one shows source and the prose remains readable

#### Scenario: Examples and untrusted data

- **WHEN** a fence appears inside a code example, user message or tool result
- **THEN** it never becomes interactive UI
