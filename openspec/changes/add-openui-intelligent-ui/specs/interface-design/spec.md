# Interface Design spec delta

## ADDED Requirements

### Requirement: Generative UI supports rich OpenUI compositions

Programs SHALL render only through registered components, inside the standard content column. Registered components SHALL NOT render model-supplied strings as raw HTML; text props SHALL render as text. Remote images SHALL load only through Radium's server, so the image host never receives the viewer's address, cookies or referrer. Model-supplied HTML, CSS or JavaScript SHALL run only in the sandboxed HTML view that the workspace switch controls.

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

#### Scenario: HTML runs only in the sandboxed view

- **WHEN** a program names an HTML-artifact component, or uses an HTML view the turn did not allow
- **THEN** validation rejects it server-side and the client shows its source instead of running it

#### Scenario: Remote image

- **WHEN** a program shows an image from a URL a tool returned
- **THEN** the browser requests it from Radium, Radium fetches it without the viewer's identity, and it refuses private, local or non-image targets

#### Scenario: Image proxy refuses other sites

- **WHEN** another site embeds Radium's image address while the user is signed in
- **THEN** the request is refused

#### Scenario: YouTube video

- **WHEN** a program embeds a YouTube video
- **THEN** it plays in a sandboxed frame from `youtube-nocookie.com`, the only third-party content a program loads directly

### Requirement: Program effects are limited to allowlisted host actions

Program effects SHALL be limited to ordinary focus and typing, local state changes (`@Set`, `@Reset`), explicit `@ToAssistant` actions that send visible text as a new user turn, and links. A link or `@OpenUrl` SHALL open only after the user confirms it in the same dialog Markdown links use. Programs SHALL NOT fetch data or invoke tools or MCP servers.

#### Scenario: Link needs confirmation

- **WHEN** the user activates a link or an `@OpenUrl` button in a program
- **THEN** a confirmation shows the full URL, and the page opens in a new tab without a referrer only after the user confirms

#### Scenario: Form values are visible

- **WHEN** the user submits a form whose action is `@ToAssistant`
- **THEN** the sent message shows the form's values and any action context below the message text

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

As assistant text streams, the renderer SHALL update each inline program in place without layout animation, preserve surrounding Markdown in order, and show saved content without entrance motion. A live program SHALL show its finished statements and SHALL keep what it already shows while later text is unfinished or invalid. Finishing a reply SHALL NOT rebuild a program that is already on screen.

#### Scenario: Partial program renders progressively

- **WHEN** the model is still streaming a program whose first statements are complete
- **THEN** the completed prefix renders and updates in place without animating size changes

#### Scenario: Reader's position while a program streams

- **WHEN** the reader watches or scrolls up in a reply while statements are added to its program
- **THEN** what is on screen stays, new parts appear below it, and the reader is not moved to another part of the reply

#### Scenario: Program fence is being typed

- **WHEN** the reply's text ends in the first characters of a program fence
- **THEN** no code block appears before the program does

### Requirement: Broken programs keep their preview while being fixed

While a reply is still open, a finished program that does not render SHALL keep its last preview, with its controls off and a note that it is being fixed. Invalid or unfinished programs SHALL show labelled inert source when the reply is finished.

#### Scenario: Broken program is being fixed

- **WHEN** a finished program does not render and its reply is still open
- **THEN** the last preview stays with a "Fixing this view" note, and the corrected program takes its place

#### Scenario: Invalid finished program falls back

- **WHEN** a stored program cannot be parsed on reload
- **THEN** the message shows the fallback block and surrounding messages render normally
