# Worker Backend — Delta

## ADDED Requirements

### Requirement: Local-AI state arrives by Worker report and a downlink notice

The per-Worker downlink SHALL carry a `local-ai` notice; on it (and on `sync`, plus a periodic re-read) the Worker SHALL re-read queued commands and report engine/model state through a machine-authenticated procedure. Notices SHALL carry no model names, tuning values, or secrets. Local-AI reports never authorize tasks.

#### Scenario: Owner queues a pull and the Worker wakes without polling tight loops

- **WHEN** the owner queues a local-AI command for a connected Worker
- **THEN** a `local-ai` notice wakes it, it claims and verifies the command, and the pull proceeds without a short-interval polling loop

#### Scenario: Lost notice heals on reconnect

- **WHEN** a Worker reconnects after missing a `local-ai` notice
- **THEN** its `sync` re-read picks up the queued command and the current reported state

### Requirement: Local-AI commands are not chat tasks

Local-AI management SHALL NOT use the sealed chat-task channel (no chat binding, tool call, receipt, or standing grant semantics), because management is workspace-scoped owner administration, not per-chat tool execution with multi-minute durations. Introducing local-AI commands MUST NOT change sealed task envelopes, receipts, stage semantics, or the contexts in which unsigned Bash is refused.

#### Scenario: Existing chat task behavior unchanged

- **WHEN** the local-AI command queue is present but idle
- **THEN** an approved Bash task still claims, executes, and receipts exactly as before, with the same refusal of unsigned commands
