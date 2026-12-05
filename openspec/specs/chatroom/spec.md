# Chatroom

## Purpose

Conversations with agents: chats, messages, visibility, tools/MCP selection,
the `POST /api/chat` generation protocol, resumable runs, titles, and chat
attachments. Chatroom owns conversations, agent configuration, and execution
approvals; it uses the Gateway pipeline for completions and may use a Worker
for host-dependent tools.

## Requirements

### Requirement: Visibility is one SQL predicate

Chat access SHALL be decided by a single statement (`authorizeChat`): `personal`
is creator-only (never the workspace owner), `shared` is creator +
`chat_members`, `workspace` is every member. Lists use the same predicate
with keyset pagination on `(last_interaction_at, id)`.

#### Scenario: Owner cannot see a personal chat

- **WHEN** a workspace owner lists or opens a member's personal chat
- **THEN** it is invisible to them, while a shared chat remains visible to its members

### Requirement: One generation at a time, resumable by any Tab

The server SHALL admit one generation at a time via a Valkey lease
(`chat:generation:{chat}`, 30 s TTL refreshed every 10 s), which is also the
liveness signal. The resumable stream's
sentinel exists before `active_stream_id` names it. Other Tabs attach with
`resumeStream()`; reloads resume on mount. `POST /api/chat` answers `409`
while a generation is active.

#### Scenario: Sender Tab closes mid-run

- **WHEN** the Tab that started a turn closes while the reply is streaming
- **THEN** a newly opened Tab still attaches to the same run and shows the complete reply

### Requirement: The answer is saved before the stream ends

On finish/stop/failure the order SHALL be: persist final messages and clear
`active_stream_id` in one transaction → end the stream → invalidate readers.
`GET /api/chat/:id/stream` returns `204` when there is no active stream, and
a `204` always means "the reply is saved" (clients refetch on `204`).

#### Scenario: Resume after completion

- **WHEN** a client resumes a chat whose turn has finished
- **THEN** it receives `204` and shows the saved reply without blanking live content

### Requirement: Stop is an explicit server-side abort

`chats.stop` (sender or chat manager) SHALL publish the abort over the bus to
the process owning the generation, which persists the partial reply as
`interrupted` through the same save path. Closing the sender's HTTP stream
never stops the run.

#### Scenario: Stop saves the partial reply

- **WHEN** `chats.stop` is called mid-generation
- **THEN** the partial reply is persisted as interrupted and the chat is no longer streaming

### Requirement: A crashed run is reaped, not stuck

A scheduled reaper SHALL clear `active_stream_id` and mark `Interrupted` any
chat whose generation heartbeat/lease has expired (server crash, redeploy,
or process death mid-generation).

#### Scenario: Server killed mid-run

- **WHEN** the server process dies during a generation and restarts
- **THEN** the chat shows `Interrupted` instead of streaming forever

### Requirement: Turns are sealed at start and at end

The incoming history SHALL be sealed and saved when the turn starts (other
Tabs see the user message immediately); the reply is sealed only to the
client's exact `recipientKey` at save time. Forks reseal history to the
fork's key. Requests require `Content-Length` (16 MiB cap).

#### Scenario: Oversized or unkeyed turn refused

- **WHEN** a turn arrives without `recipientKey` or over the size cap
- **THEN** it is refused instead of stored unsealed

### Requirement: Titles never store plaintext prompts

Title generation SHALL run in-process from the first turn's in-memory
plaintext (or the explicit regenerate input) and store only the sealed
title. No job/outbox row may carry the prompt.

#### Scenario: Title appears sealed

- **WHEN** the first turn completes and the title model answers
- **THEN** other readers open the sealed title and no plaintext prompt exists in Postgres or Valkey

### Requirement: Tools are owner-gated where they execute

Worker tools SHALL run only for the workspace owner's turns; a member's turn with
a Worker selected executes without Worker tools rather than failing. Members
see MCP server names, not URLs. Code Mode interactions are one Valkey hash
per prompt (180 s + 60 s grace), answerable once by the user whose turn
opened it.

#### Scenario: Member turn without Worker tools

- **WHEN** a member sends a turn in a chat with a Worker selected
- **THEN** the turn succeeds without Worker tool execution

### Requirement: Attachments are encrypted and reference-counted

Chat files SHALL be encrypted-only, referenced by `chat_files`; readers of
any referencing chat may download. A sweep deletes unreferenced files older
than 24 h. Downloads are always `attachment`/`application/octet-stream` and
carry their E2EE coordinates in the URL fragment.

#### Scenario: Unreferenced file is swept

- **WHEN** an uploaded file is referenced by no chat for over 24 h
- **THEN** the sweep deletes it, while referenced attachments survive
