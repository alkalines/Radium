# Interface design spec delta

## ADDED Requirements

### Requirement: Inspect and reproduce requests

The Playground SHALL support structured and raw JSON editing, copying the request, virtual command and response, and inspecting probabilities and vector previews with existing harness controls.

#### Scenario: Reproduce a request

- **WHEN** an owner edits valid JSON and copies the virtual command
- **THEN** the command represents the edited request and invalid edits block sending

### Requirement: Playground is an owner-only mode of an empty Session Tab

The upper-left Playground control SHALL switch the current New Session Tab in place. The ambient field SHALL cover the entire Tab behind the Radium Playground header and centered workbench. JSON and model IDs SHALL be Machine text. Errors SHALL appear verbatim within display bounds. Playground SHALL NOT appear in Settings.

#### Scenario: Edit a request

- **WHEN** an owner enters Playground
- **THEN** one card holds the operation controls, request editor and inspector without a history rail, with the inspector below the editor on narrow screens

#### Scenario: Discover Playground

- **WHEN** an owner hovers over or keyboard-focuses the circular terminal button
- **THEN** it expands to show “Playground” and returns to the icon when neither hovered nor focused

#### Scenario: Return to an unsent draft

- **WHEN** an owner enters Playground and returns to New Session
- **THEN** the same Tab contains the original draft and choices without creating a chat

### Requirement: Cloud sessions and temporary generations

The Playground SHALL retain successful non-temporary runs on the Radium server by user and workspace and allow opening, editing, rerunning and deleting them. Temporary runs SHALL stay out of history and disappear on leaving Playground. Storage failures SHALL leave the live response available.

#### Scenario: Find a generation on Home

- **WHEN** an owner selects Playground on Home
- **THEN** they can search their workspace's saved generations by title, operation or model, open one in a new Tab or delete it from Home

#### Scenario: Review before rerunning

- **WHEN** the owner opens a saved generation
- **THEN** its original request and response appear without making another call until the owner sends again

#### Scenario: A temporary experiment

- **WHEN** the owner sends with Temporary enabled and returns to the draft
- **THEN** reopening Playground shows no history entry or restored payload for that run

#### Scenario: Switch workspace or account

- **WHEN** the owner switches user or workspace
- **THEN** the previous scope's history and active experiment are absent

#### Scenario: Owner runs a decisions question and reads raw answers

- **WHEN** the owner picks a decisions model, writes state and a choice question, and sends
- **THEN** the right pane shows the status, latency, usage, and the verbatim JSON answers in Machine text, while the typed winner and probabilities remain readable as ordinary Inter text beside it

#### Scenario: Reload discards playground input

- **WHEN** the owner reloads the Playground section mid-edit
- **THEN** the panes reset to empty defaults, demonstrating no draft was persisted in server state or the workspace

#### Scenario: Planned generation panes are honest placeholders

- **WHEN** the owner views the capability list before Image generation ships
- **THEN** Image, Video, STT, and TTS read as planned and disabled, with no sample output implying a working generator

#### Scenario: Switch modes in the centered workbench

- **WHEN** the owner hovers or focuses the chat or ghost icon
- **THEN** the control expands to describe its action, and the ghost indicates whether temporary mode is active without inserting text into the editor
