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
