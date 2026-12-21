# Interface Design spec delta

## ADDED Requirements

### Requirement: Generative UI supports rich OpenUI compositions

Programs SHALL render exclusively through Radium-registered components built on semantic tokens (flat surfaces, no added shadows, gradients, or decorative chrome) inside the standard content column. Registered components SHALL NOT render model-controlled strings as raw HTML and SHALL NOT pass model-controlled strings to `href`/`src` or navigation targets; text props render as text. There SHALL be no component that renders model-supplied HTML, CSS, or JavaScript, in an iframe or otherwise.

#### Scenario: A status card includes a follow-up

- **WHEN** an enabled assistant response contains a Stack with a Card, CardHeader, TextContent and Buttons
- **THEN** the message displays the title, subtitle, status and clickable action in the current light or dark theme

#### Scenario: Explore a report

- **WHEN** a reply groups charts, tables and form controls inside a layout
- **THEN** the user can explore the report inside the conversation column and interact with local controls without a network request

#### Scenario: Earlier inline replies

- **WHEN** a saved reply uses the original Radium component signatures
- **THEN** it remains readable under its original component definitions

#### Scenario: Markup in a text prop stays text

- **WHEN** a program passes `<script>` markup as a Text prop
- **THEN** it displays as literal text and executes nothing

#### Scenario: No escape-hatch component exists

- **WHEN** a program names an HTML-artifact or script component
- **THEN** validation rejects it server-side and the renderer drops it client-side

### Requirement: Program effects are limited to allowlisted host actions

Program effects SHALL be limited to ordinary focus and typing, local state changes (`@Set`, `@Reset`) and explicit `@ToAssistant` actions that send visible text as a new user turn. Programs SHALL NOT fetch data, navigate, open URLs, or invoke tools or MCP servers.

#### Scenario: Button click becomes a user message

- **WHEN** the user activates a `@ToAssistant("Explain this chart")` button
- **THEN** that text is sent as the next user turn and nothing else executes

#### Scenario: Display form state stays local

- **WHEN** the user types into a bound field
- **THEN** the value lives only in that rendered program's local state

#### Scenario: Forms stay inline

- **WHEN** an assistant reply includes a form
- **THEN** it stays in the message and leaves the Composer available after generation

### Requirement: Streaming and history rendering are stable and causal

As assistant text streams, the renderer SHALL update each inline program in place without layout animation, preserve surrounding Markdown in order, and show saved content without entrance motion. Invalid prefixes SHALL stay quiet while streaming. Invalid or unfinished programs SHALL show labelled inert source when finished.

#### Scenario: Partial program renders progressively

- **WHEN** the model is still streaming a program whose first statements are complete
- **THEN** the completed prefix renders and updates in place without animating size changes

#### Scenario: Invalid finished program falls back

- **WHEN** a stored program cannot be parsed on reload
- **THEN** the message shows the fallback block and surrounding messages render normally
