# Interface Design spec delta

## ADDED Requirements

### Requirement: Generative UI renders only through the Radium component vocabulary

Programs SHALL render exclusively through Radium-registered components built on semantic tokens (flat surfaces, no added shadows, gradients, or decorative chrome) inside the standard content column. Registered components SHALL NOT render model-controlled strings as raw HTML and SHALL NOT pass model-controlled strings to `href`/`src` or navigation targets; text props render as text. There SHALL be no component that renders model-supplied HTML, CSS, or JavaScript, in an iframe or otherwise.

#### Scenario: Markup in a text prop stays text

- **WHEN** a program passes `<script>` markup as a Text prop
- **THEN** it displays as literal text and executes nothing

#### Scenario: No escape-hatch component exists

- **WHEN** a program names an HTML-artifact or script component
- **THEN** validation rejects it server-side and the renderer drops it client-side

### Requirement: Program effects are limited to allowlisted host actions

The only effects a rendered program may produce are `@ToAssistant` (the given text as the user's next message after explicit activation), `@Set`/`@Reset` (local component state), ordinary focus/typing, and — only for a form the agent rendered in waiting mode — submission of its bounded field values as that tool call's result. Programs SHALL NOT fetch data, navigate, open URLs, or invoke tools or MCP servers.

#### Scenario: Button click becomes a user message

- **WHEN** the user activates a `@ToAssistant("Explain this chart")` button
- **THEN** that text is sent as the next user turn and nothing else executes

#### Scenario: Display form state stays local

- **WHEN** the user types into a form component bound with `@Set` in a non-waiting program
- **THEN** the value lives only in that rendered program's local state

#### Scenario: Waiting form submit leaves exactly once

- **WHEN** the user submits a waiting-mode form
- **THEN** its values go to the waiting tool call as structured data, the form locks against a second submit from any Tab, and no duplicate user message appears

### Requirement: Streaming and history rendering are stable and causal

While the tool input streams, the renderer SHALL update incrementally from the accumulated program text without layout animation, and content present at load SHALL render with `initial={false}` per the motion rules. A program that fails to parse at any point SHALL degrade to a labelled fallback (nothing during streaming; a quiet code block for a finished invalid program) and SHALL never blank or crash the message list.

#### Scenario: Partial program renders progressively

- **WHEN** the model is still streaming a program whose first statements are complete
- **THEN** the completed prefix renders and updates in place without animating size changes

#### Scenario: Invalid finished program falls back

- **WHEN** a stored program cannot be parsed on reload
- **THEN** the message shows the fallback block and surrounding messages render normally
