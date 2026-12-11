# Spec Delta

## ADDED Requirements

### Requirement: The pull pop-up offers a searchable catalogue

The pull pop-up's first step SHALL present a Catalogue holding the built-in serving presets and, when the preview Worker reports one, Hipfire's pullable registry entries. Hipfire entries SHALL show tag, size and quant when known, whether that Worker already has the entry pulled, and Hipfire as their backend. The catalogue SHALL be searchable by tag, file name, or quant.

#### Scenario: Hipfire registry tags are browsable and searchable

- **WHEN** the owner opens Pull model and the preview Worker reports Hipfire installed with registry entries such as `qwen3.5:9b`
- **THEN** the catalogue lists the entry with its tag, size, and quant, marked pulled only when the preview Worker reports it downloaded, and typing `bonsai` in the search narrows the list to matching tags

### Requirement: The custom path lives in an accordion below the catalogue

Below the catalogue, a collapsed-by-default Accordion titled "Custom model" SHALL hold the custom-reference path. Opening it SHALL select that path, and selecting a catalogue entry SHALL select the catalogue path. When no Worker reports any catalogue entries, the catalogue area SHALL say so honestly and point at the accordion instead of showing an empty list.

#### Scenario: The custom path lives in the accordion below

- **WHEN** the owner opens the "Custom model" accordion and pastes a Hugging Face reference
- **THEN** it resolves on the preview Worker exactly as the custom path did before, and the catalogue entries above are no longer the selection

#### Scenario: No catalogue reported yet

- **WHEN** no online Worker reports presets or a Hipfire registry
- **THEN** the catalogue area states that no catalogue entries were reported yet and points at the custom model accordion instead of rendering an empty choice list

### Requirement: A catalogue Hipfire entry pulls its registry tag with Hipfire

Selecting a Hipfire catalogue entry and confirming through Workers and Review SHALL queue one pull per selected Worker with Hipfire as the backend and the entry's tag as the reference, with no variant or context to choose. Draft sidecar tags that the Hipfire registry pulls alongside a base model SHALL NOT be offered as catalogue entries. A Worker whose Hipfire cannot answer the registry listing contributes no catalogue entries and the rest of the pull flow is unaffected.

#### Scenario: Pulling a catalogue entry queues a Hipfire pull per Worker

- **WHEN** the owner selects `qwen3.5:9b` from the catalogue, picks two Workers, and confirms at Review
- **THEN** each selected Worker receives one signed pull naming Hipfire and `qwen3.5:9b`, and the Review summary names Hipfire as the backend

#### Scenario: Draft sidecars are not catalogue entries

- **WHEN** the Worker's Hipfire registry listing includes a draft tag such as `qwen3.5:9b-draft`
- **THEN** the catalogue does not offer it as a standalone entry, because the base model's pull already fetches its declared sidecars

#### Scenario: A silent Hipfire leaves the catalogue to the presets

- **WHEN** the preview Worker's Hipfire binary and container both fail to answer the registry listing
- **THEN** the catalogue shows the presets (or the honest empty state) with no Hipfire entries, and the custom accordion path works unchanged
