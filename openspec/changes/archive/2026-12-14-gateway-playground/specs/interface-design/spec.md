# Interface design spec delta

## ADDED Requirements

### Requirement: Inspect and reproduce requests

The Playground SHALL support structured and raw JSON editing, copying the request, virtual command and response, and inspecting probabilities and vector previews with existing harness controls.

#### Scenario: Reproduce a request

- **WHEN** an owner edits valid JSON and copies the virtual command
- **THEN** the command represents the edited request and invalid edits block sending

#### Scenario: Recreate the request with curl

- **WHEN** an owner activates Copy curl command at the bottom of the editor
- **THEN** the clipboard holds a curl call against the operation's equivalent HTTP endpoint carrying the current body and a bearer API-key placeholder, and an invalid draft offers no curl

### Requirement: Playground is an owner-only Tab at /playground

The Playground SHALL be its own Window screen at `/playground`, entered from a New Session draft or from Home's Playground list, held by a single Playground Tab in the Tab strip, and SHALL NOT be a mode of a Session Tab or appear in Settings.

#### Scenario: Leaving and returning keeps the experiment

- **WHEN** an owner edits the workbench, switches to another Tab, and returns to the Playground Tab
- **THEN** the same editor, operation, Temporary state and response are still there, and no request was reissued

#### Scenario: One Playground Tab

- **WHEN** the owner opens `/playground` again from a draft, from Home, or from a saved generation
- **THEN** the existing Playground Tab is focused instead of a second one appended, and its close control behaves like any other Tab's

#### Scenario: Discover Playground

- **WHEN** an owner hovers over or keyboard-focuses the circular terminal button on a New Session draft
- **THEN** it expands to show “Playground” and returns to the icon when neither hovered nor focused, and activating it navigates to `/playground`

#### Scenario: Return to an unsent draft

- **WHEN** an owner leaves `/playground` back to their New Session Tab
- **THEN** the same Tab contains the original draft and choices without creating a chat

#### Scenario: Member opens the Playground directly

- **WHEN** a workspace member opens `/playground` directly
- **THEN** an owner-only notice replaces the workbench, with no editor, history or run

### Requirement: Playground workbench fills the Panel without a REST-client bar

The workbench SHALL fill the Panel — a title and operation toolbar above the request editor and response inspector side by side, stacked on narrow screens — without the empty-Session ambient or wordmark. The equivalent HTTP method and path SHALL NOT be presented as a REST-client bar; at most the path appears as a quiet Machine-text note in the response footer. JSON and model IDs SHALL be Machine text, and errors SHALL appear verbatim within display bounds.

#### Scenario: Edit a request

- **WHEN** an owner opens `/playground`
- **THEN** one full-Panel workbench holds the operation controls, request editor and inspector without a history rail, with the inspector below the editor on narrow screens

#### Scenario: Selectors drive the workbench

- **WHEN** an owner opens the operation selector
- **THEN** the live operations are selectable and the planned operations below them are listed disabled with icons and Planned tags, and the editor selector switches the left pane between Parameters and JSON

#### Scenario: Toolbar reads as one row

- **WHEN** an owner views the Playground toolbar at a wide window
- **THEN** the way back and the operation selector lead, the wordmark with its Experimental tag centers, and New generation and Temporary trail on one row, with the returning controls drawn as ghost pills at the selectors' height rather than bordered buttons, and their labels expanding on hover or focus without covering the wordmark

#### Scenario: Toolbar wraps on narrow windows

- **WHEN** the window is too narrow for the row
- **THEN** the wordmark takes the first line and the controls share the next, and neither expanding label pushes past the toolbar's edges

### Requirement: Playground results are presented visually, not as raw JSON

The response pane SHALL present typed, visual results — a vector map for embeddings, the state text with extracted spans highlighted for extractions, and probability bars for decisions — and SHALL NOT render a raw JSON response pane. Copying the response and the verbatim error message SHALL remain available.

#### Scenario: Embeddings render as a vector map

- **WHEN** an embeddings call returns vectors
- **THEN** the pane shows them as a map (dimensions across, vectors down; hue for sign, shade for magnitude, values on hover) and notes any sampling past the display caps, instead of a list of numbers

#### Scenario: Extraction spans light up in the state

- **WHEN** extraction answers carry spans into the state text
- **THEN** those spans are highlighted in the state beside each field's value, confidence and null probability

#### Scenario: Errors stay readable without the JSON pane

- **WHEN** a call returns an error envelope
- **THEN** its message appears verbatim in the response pane

### Requirement: Cloud sessions and temporary generations

The Playground SHALL retain successful non-temporary runs on the Radium server by user and workspace and allow opening, editing, rerunning and deleting them. Temporary runs SHALL stay out of history and disappear on leaving Playground. Storage failures SHALL leave the live response available.

#### Scenario: Find a generation on Home

- **WHEN** an owner selects Playground on Home
- **THEN** they can search their workspace's saved generations by title, operation or model, open one on the `/playground` screen or delete it from Home

#### Scenario: Review before rerunning

- **WHEN** the owner opens a saved generation
- **THEN** its original request and response appear without making another call until the owner sends again

#### Scenario: A temporary experiment

- **WHEN** the owner sends with Temporary enabled and leaves `/playground`
- **THEN** reopening the Playground shows no history entry or restored payload for that run

#### Scenario: Switch workspace or account

- **WHEN** the owner switches user or workspace
- **THEN** the previous scope's history and active experiment are absent

#### Scenario: Owner runs a decisions question and reads raw answers

- **WHEN** the owner picks a decisions model, writes state and a choice question, and sends
- **THEN** the right pane shows the status, latency, usage, and the verbatim JSON answers in Machine text, while the typed winner and probabilities remain readable as ordinary Inter text beside it

#### Scenario: Reload discards playground input

- **WHEN** the owner reloads `/playground` mid-edit
- **THEN** the panes reset to empty defaults, demonstrating no draft was persisted in server state or the workspace

#### Scenario: Planned generation panes are honest placeholders

- **WHEN** the owner views the capability list before Image generation ships
- **THEN** Image, Video, STT, and TTS read as planned and disabled, with no sample output implying a working generator

#### Scenario: Toggle temporary mode in the toolbar

- **WHEN** the owner activates the expanding ghost pill in the Playground toolbar
- **THEN** the pill shows the pressed state and expands to name the action on hover or focus, without inserting text into the editor, and the next run is not saved
