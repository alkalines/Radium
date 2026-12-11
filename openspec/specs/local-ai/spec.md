# local-ai Specification

## Purpose

Managed local inference engines on Worker machines: bounded engine output on failed operations, beside the fixed error codes.

## Requirements

### Requirement: Failed operations carry bounded engine output to the owner

A failed local-AI operation SHALL carry a bounded excerpt of the engine's own output beside its unchanged fixed error code, through the Worker report and the command receipt, readable only through the owner-only local-AI surfaces. The excerpt SHALL be capped, control-stripped, and redacted for token-shaped secrets before it leaves the Worker, and SHALL NEVER contain constructed command lines, environment values, passwords, prompts, or completions.

#### Scenario: A model the engine cannot load names why

- **WHEN** the owner asks a Worker to load a model and the engine refuses (for example an architecture its bundled runtime does not know, or a missing multimodal projector file)
- **THEN** the failed operation shows the same fixed error code as before plus the engine's own refusal text, captured from the engine's error response on that machine

#### Scenario: A container that dies at startup shows its logs

- **WHEN** a Docker-backed model (vLLM or a custom image) exits during startup and never becomes healthy
- **THEN** the failed operation carries the tail of that container's logs, so the owner sees the startup traceback without leaving Radium

#### Scenario: The excerpt is bounded and redacted

- **WHEN** engine output is thousands of lines or contains a credential-shaped token (a Hugging Face token, a bearer token, or a `token=` assignment)
- **THEN** at most 48 lines of at most 512 characters are reported, and the credential-shaped text is redacted before it leaves the Worker

#### Scenario: No engine output was captured

- **WHEN** an operation fails in a way that produced no engine output (for example the command was refused before any engine call), or the Worker predates excerpts
- **THEN** the failure shows its fixed code and plain-language text with no excerpt, and no "View engine output" affordance is offered

### Requirement: Engine output opens in a terminal pop-up

When a failed operation or model row carries an engine-output excerpt, the owner surface SHALL offer a "View engine output" action that opens a pop-up showing the excerpt as Machine text on the terminal surface, with the operation's fixed code named beside it and a way to copy the excerpt. The pop-up SHALL NOT appear for failures without an excerpt.

#### Scenario: Opening the output of a failed load

- **WHEN** the owner selects "View engine output" on a failed load
- **THEN** a dialog shows the engine's captured output verbatim as terminal text, labelled with the operation and its fixed error code, and copying it yields exactly the captured lines

#### Scenario: The generic failure no longer claims output is withheld

- **WHEN** a failure has a fixed generic code and no captured excerpt
- **THEN** its text says no engine output was captured for this failure and names the retry or on-machine inspection step, instead of stating that engine output never reaches Radium

### Requirement: Owners can force an on-demand Worker re-scan

An owner SHALL be able to queue a signed `refresh` command for a certified Worker. On claiming it, the Worker SHALL re-detect engines, re-list models and hardware, send a fresh bounded report, and receipt `done` — without mutating any engine. Verification matches every other command: an unsigned, forged, non-owner, stale, or replayed refresh is refused with its fixed code and triggers no scan. Queued while offline, it runs on reconnect.

#### Scenario: Refresh advances the reported state now

- **WHEN** the owner queues a refresh for a connected Worker whose last report is minutes old (for example after installing an engine outside Radium)
- **THEN** the Worker claims it, re-scans, and its next stored report carries a current `observedAt` with the fresh engines and models, and the command receipts `done` without any engine mutation

#### Scenario: Forged refresh takes no action

- **WHEN** a refresh claim does not verify as an owner-signed, fresh, unreplayed command
- **THEN** the Worker receipts it failed with the fixed refusal code and runs no scan for it

#### Scenario: Refresh queued while offline runs on reconnect

- **WHEN** the owner queues a refresh and the Worker is offline, then the Worker reconnects
- **THEN** the queued refresh is claimed on the reconnect `sync`, a fresh report follows, and the command receipts `done`

### Requirement: The pull pop-up names which backends can serve the chosen variant

When a custom pull has a resolved variant whose format is known, the pop-up SHALL name, from the format lists the preview Worker reports per engine, which backends can serve that format and which cannot — on the variant choices and on the backend choices — and SHALL NOT claim a verdict for a backend whose format list is unreported or for a variant whose format is unknown.

#### Scenario: A GGUF variant names its serving backends

- **WHEN** the owner resolves a Hugging Face reference whose chosen variant is a GGUF file and the preview Worker reports Docker Model Runner and Ollama serving `gguf` while Hipfire and vLLM (Docker) do not
- **THEN** the variant row names Docker Model Runner and Ollama as serving it, and the backend choices mark Hipfire and vLLM (Docker) as not serving GGUF

#### Scenario: Hipfire's registry-only path is explained in words

- **WHEN** the owner chooses Hipfire for a pull whose variant format is `gguf` or a safetensors format
- **THEN** the pop-up explains that Hipfire does not convert GGUF or safetensors weights into its own shape and pulls only models from its own registry, and names a backend that can serve the variant instead

#### Scenario: Unknown format claims nothing

- **WHEN** the resolved reference carries no format evidence (for example a bare engine tag)
- **THEN** the pop-up shows no serving or not-serving verdict for any backend and the pull proceeds on the Worker's own checks

### Requirement: A proven-incompatible backend and variant pairing cannot queue a pull

When the preview Worker's report (or a selected Worker's preflight verdict) proves the chosen backend cannot serve the chosen variant's known format, the pop-up SHALL block continuing past Configure and block the Pull action with that reason named, and SHALL NOT offer "Pull anyway" for it; an unknown format or an unreported format list SHALL NOT block.

#### Scenario: GGUF paired with Hipfire is refused before anything downloads

- **WHEN** the owner chooses Hipfire and a GGUF variant on a Worker whose report proves Hipfire serves only its own format
- **THEN** the pop-up names Hipfire as unable to serve GGUF, disables continuing and pulling with that reason, and no pull command is queued

#### Scenario: Pull anyway never overrides a format refusal

- **WHEN** a preflight verdict names serving backends that exclude the chosen backend for the variant's known format
- **THEN** "Pull anyway" is not offered for that pairing, while hard insufficiencies that a pull could still survive (memory, disk, a missing engine) keep their existing confirmation

#### Scenario: The default backend prefers one that serves the format

- **WHEN** the owner has not chosen a backend and the resolved variant's format is known
- **THEN** the default backend is an available backend that serves that format when one exists, falling back to the previous preference (Docker Model Runner first, then any available backend) only when none is proven to serve it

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
