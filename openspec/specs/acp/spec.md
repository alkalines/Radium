# ACP

## Purpose

Agent Client Protocol sessions: agent definitions/catalogue, sessions and
the command queue, permission/elicitation interactions, sequenced frame
streaming over the live log, warm/cold retention, and ACP usage. ACP is
sealed-only; the Worker's ACP host runs external agent processes and relays
frames through the server.

## Requirements

### Requirement: ACP has no plaintext path

There SHALL be no keyless/plaintext mode, no legacy sidecars, and no
`draft`/`config`/`commands` plaintext columns. Configuration travels only in
sealed frames; `acp.session.defaults` gives agent defaults before
`session/new`. Errors are plain tRPC codes/messages (no `ACP_*` channel);
the Worker treats 4xx as permanent except 401/408/429/499, which it retries.

#### Scenario: Unkeyed workspace cannot create an ACP session

- **WHEN** a session is created in a workspace without keys or certification
- **THEN** creation is refused rather than storing a plaintext session

### Requirement: Agent definitions need signed owner authorization

Agent definitions SHALL require the owner's signed `authorization` (a
separate input) and a keyed workspace. `createSession` is owner-only, needs a
certified Worker, and derives the working directory server-side.

#### Scenario: Unsigned definition refused

- **WHEN** an agent definition is submitted without the owner's signed authorization
- **THEN** it is not stored and the Worker is never told about it

### Requirement: Chat readers may act on ACP chats

Any reader of an ACP chat SHALL be able to rename, pin, delete, prompt, and
answer interactions (`chatActorProcedure`). Deletion queues the signed close/delete
for the Worker; scope changes require the next `acpBinding`; `chats.setWorker`
refuses ACP chats and `POST /api/chat` answers `409` for them.

#### Scenario: Reader answers a permission prompt

- **WHEN** an elicitation is pending and a chat reader answers it
- **THEN** the answer is relayed to the agent through the interaction record and downlink notice

### Requirement: Frames are sequenced with epoch recovery

Frames SHALL use the live log's sequenced append on topic
`acp:{chat}:{epoch}` with event IDs `<epoch>~<offset>` (resume inside the
epoch). `appendFrames` answers `ok`, `cold`, or `restart`; `restart` makes
the Worker open a new epoch with a snapshot. **No Postgres write happens per
frame.**

#### Scenario: Worker restart mid-turn recovers

- **WHEN** a Worker restarts mid-turn and opens epoch 2
- **THEN** both viewers show the replayed transcript, the interrupted turn as failed, and a new turn works — with only turn-boundary Postgres writes

### Requirement: Warmth comes from open subscriptions

An open `acp.stream` subscription SHALL keep the chat in the Valkey sorted
set `acp:warm:{workerId}` (refresh 60 s, cold 5 min after last refresh, max
64 warm chats per Worker). Warming notifies the Worker (`acp-warm`); there
are no viewer heartbeats.

#### Scenario: Second viewer keeps the session warm

- **WHEN** a second Tab opens an ACP session and stays visible
- **THEN** the Worker holds the session warm and streams to both viewers

### Requirement: Commands are claimed atomically

The command queue SHALL claim with a single conditional update
(`UPDATE … WHERE status='pending' RETURNING`). Downlink notices
(`acp-commands`, `acp-warm`, `acp-answers`, `acp-definitions`) trigger
re-reads; the Worker also re-reads on `sync` and every 30 s, emitting only
changed results. `recover()` runs before subscriptions start.

#### Scenario: Two Workers cannot claim one command

- **WHEN** two Workers race the same pending command
- **THEN** exactly one claim succeeds

### Requirement: ACP usage is recorded at turn boundaries

`recordAcpTurn` SHALL run inside the lifecycle transaction (callers wake job
runners after commit). `usage.chatCost` returns `null` — never throws — for
chats without usage rows.

#### Scenario: Cost for a chat with no usage

- **WHEN** `usage.chatCost` is called for a chat with no recorded turns
- **THEN** it returns `null`
