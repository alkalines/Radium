# Interface design spec delta

## ADDED Requirements

### Requirement: The Playground is a two-pane developer workbench inside Gateway settings

Settings → Gateway SHALL include an owner-only `Playground` section: a two-pane workbench (request controls left, raw response right, no added shadows/gradients), wider than the standard settings column as an exception for this screen only. JSON, bodies, and model ids SHALL be Machine text; errors SHALL show verbatim (bounded) in the response pane. Request content SHALL live only in client state, discarded on reload, and Image/Video/Audio SHALL be disabled `Planned` entries.

#### Scenario: Owner runs a decisions question and reads raw answers

- **WHEN** the owner picks a decisions model, writes state and a choice question, and sends
- **THEN** the right pane shows the status, latency, usage, and the verbatim JSON answers in Machine text, while the typed winner and probabilities remain readable as ordinary Inter text beside it

#### Scenario: Reload discards playground input

- **WHEN** the owner reloads the Playground section mid-edit
- **THEN** the panes reset to empty defaults, demonstrating no draft was persisted in server state or the workspace

#### Scenario: Planned generation panes are honest placeholders

- **WHEN** the owner views the capability list before Image generation ships
- **THEN** Image, Video, and Audio read as planned and disabled, with no sample output implying a working generator
