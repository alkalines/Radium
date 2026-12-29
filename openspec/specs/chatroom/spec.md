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

Title generation SHALL run in-process from the first turn's in-memory plaintext (or
regenerate input) and store only the sealed title; no job/outbox row may carry the prompt.
When a decisions title model is configured and routable, the title SHALL come from extracted
`title`/`emoji` fields sanitized as today, falling back to the LLM path on any extraction
failure. Both paths SHALL use the chat-attributed capture context, under the same telemetry
flags and privacy filtering as the turn itself.

#### Scenario: Title appears sealed

- **WHEN** the first turn completes and the title model answers
- **THEN** other readers open the sealed title and no plaintext prompt exists in Postgres or Valkey chat storage

#### Scenario: Decisions title path produces the sealed title

- **WHEN** a decisions title model is configured and routable, and the first turn completes
- **THEN** the sealed title comes from the extracted fields (sanitized to the same rules; a null value uses the answer's `guess` when present)

#### Scenario: Title generation is captured like the turn

- **WHEN** workspace capture is enabled and a first turn (or regenerate) generates a title by either path
- **THEN** a telemetry request is captured with the same chat attribution and record flags as the turn's own generation, and read visibility follows the chat-visibility predicate exactly as for turn captures

#### Scenario: Extraction failure falls back to the LLM title

- **WHEN** the configured decisions model refuses, returns null title and emoji values, or is unreachable
- **THEN** the LLM title path generates the title as before, with no configured decisions model the behavior is exactly the pre-change LLM path, and neither path surfaces provider errors (which can echo the prompt) to readers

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

### Requirement: A native chat's Worker selection carries its execution target

A built-in chat's persisted Worker selection SHALL carry an execution target (host by default, or sandbox) beside worker, directory, and tools, settable only via draft creation or the saved-chat Worker change under existing owner authority. Approvals and the Read grant SHALL sign the target; dispatch SHALL stamp the stored target; a selection without a Worker SHALL NOT be effective as sandboxed. Forks and Project moves SHALL preserve it.

#### Scenario: Sandbox target persists on the chat

- **WHEN** the owner creates a native chat with a Worker and sandbox execution, then reopens it in another Tab
- **THEN** the chat shows the same Worker selection with the sandbox target, and its next turn's Worker tools run sandboxed

#### Scenario: Member sees but cannot change the target

- **WHEN** a workspace member opens a sandbox-target chat with a Worker selected
- **THEN** the member sees a plain Worker label, cannot change the target, and their turn still succeeds without Worker tools

#### Scenario: Sandbox target without a Worker is not stored as sandboxed

- **WHEN** the owner enables Worker tools with sandbox execution but no Worker
- **THEN** the choice is shown unavailable and sending does not persist a sandboxed selection with no Worker

### Requirement: Target changes apply between turns and invalidate the standing grant

Changing a saved native chat's execution target SHALL apply to subsequent turns, SHALL NOT redirect a turn or a staged edit preview already in flight, and SHALL drop the standing Read grant so it must be re-signed under the new target. An ACP chat SHALL refuse Worker-selection changes including target-only changes exactly as today.

#### Scenario: Flip between turns

- **WHEN** the owner flips a native chat from host to sandbox between turns
- **THEN** the next turn's tools run inside the sandbox, any preview staged under host execution cannot be applied under the sandbox target, and the previous Read grant no longer authorizes reads

#### Scenario: ACP chat refuses the change

- **WHEN** a client attempts `chats.setWorker` with only an execution-target change on an ACP chat
- **THEN** the change is refused, as every Worker change is for ACP chats

### Requirement: Sandbox-required means sandbox or an explicit tool failure, never host

When a native chat requires sandbox execution, Worker tool execution SHALL happen inside the sandbox or fail with a fixed explicit reason; it SHALL NOT silently run on the host and SHALL NOT silently drop the configured tools. This does not change the member rule: a member's turn in the same chat still executes without Worker tools.

#### Scenario: Required sandbox unavailable at turn time

- **WHEN** an owner's turn in a sandbox-target chat runs on a Worker that no longer reports sandbox availability
- **THEN** the turn's Worker tool calls fail with the fixed sandbox reason and no file or Bash execution occurs on the host

#### Scenario: Same chat, member turn unaffected

- **WHEN** a member sends a turn in that same sandbox-target chat
- **THEN** the turn succeeds without Worker tools, exactly as a host-target chat's member turn does

### Requirement: Harness connectors work without a Worker

The Harness SHALL offer a default-on selectable Radium tool set to owners and members on tool-capable turns. Its virtual Bash command and Code Mode functions SHALL discover and run the same live Playground connectors within the caller's workspace without executing shell code or requiring a Worker.

#### Scenario: Member uses a connector

- **WHEN** a member runs `radium list` then calls Decisions or Embeddings by virtual command or enabled Code Mode
- **THEN** discovery lists only routable models by operation and either path returns the connector result without credentials

#### Scenario: Tool selection applies to both paths

- **WHEN** the turn disables Radium tools
- **THEN** neither the virtual command nor the Code Mode functions are offered

#### Scenario: Unauthorized or unsupported invocation

- **WHEN** access has been revoked or a call specifies another workspace, shell syntax outside arguments, or a planned connector
- **THEN** the call fails before any upstream or host execution

### Requirement: Skill and AGENTS.md sections append after the invariant orientation

The chat system prompt SHALL keep the invariant orientation first and append merged AGENTS.md, the skills catalog, the CodeMode catalog, and model identity in that order. When the workspace system prompt is disabled, AGENTS.md and catalog sections SHALL still be delivered (as instructions alone, or folded into the `load_skill` description), never silently dropped.

#### Scenario: Catalog survives a disabled system prompt

- **WHEN** the workspace system prompt is disabled and skills are enabled
- **THEN** the model still receives the skill catalog and can load a skill in the first step

#### Scenario: Prefix stays invariant

- **WHEN** two turns of the same chat run with the same model and CodeMode state
- **THEN** everything before the AGENTS.md section is byte-identical between the turns

### Requirement: Nested guidance reaches the next model step once

Chatroom SHALL deliver newly discovered instructions as path-labelled context before the next model step without rewriting the initial prompt. The chat trace SHALL show each newly loaded project-relative path without the body. Guidance SHALL remain sealed at rest and apply only to authorized owner turns for the same Worker, directory and execution target. A path SHALL be delivered once while its entry remains in model-visible history.

#### Scenario: Code Mode discards the read result

- **WHEN** an `execute` call reads two files under the same nested `AGENTS.md` and returns only a count
- **THEN** the next model step receives the guidance once and the trace shows one loaded path

#### Scenario: History no longer includes the guidance

- **WHEN** an instruction entry leaves model-visible history and the agent reads another file in its directory
- **THEN** the next model step receives that guidance again

#### Scenario: Execution context changes

- **WHEN** the Worker, selected directory or execution target changes, or a member continues the chat
- **THEN** prior nested instructions are excluded from active guidance and cannot suppress discovery for a newly authorized target

### Requirement: load_skill is a selectable tool set

A built-in tool set `skills` (default on) SHALL control the `load_skill` tool through the existing workspace-default and per-chat override selection, on tool-capable turns only. Loading a skill name that is disabled, shadowed-out, unknown, or outside the caller's scopes SHALL return a fixed error result, never a neighbouring skill's body.

#### Scenario: Tool set off removes the catalog and the tool

- **WHEN** a chat disables the `skills` tool set
- **THEN** the prompt has no catalog section and the model has no `load_skill` tool

#### Scenario: Inside CodeMode the tool is callable

- **WHEN** CodeMode is enabled and a skill matches the task
- **THEN** the model can load the skill via `tools.load_skill` inside `execute` and via the direct tool when offered

### Requirement: The radium-playground system skill ships built-in

The server SHALL bundle a system skill named `radium-playground` describing the `radium_bash` virtual commands and the `tools.radium.*` CodeMode functions (decisions, extractions, embeddings), available in every workspace catalog subject to workspace disable, and it SHALL NOT claim capabilities the connectors do not have.

#### Scenario: Playground skill loads without a Worker

- **WHEN** a member turn with no Worker loads `radium-playground`
- **THEN** the body is returned from server assets and names only the existing connector operations

### Requirement: Web chat network diagnostics

The web Session SHALL show and copy transient browser network failure details including the operation, failure stage, UTC time and elapsed time without including chat identifiers or request content.

#### Scenario: Sending or resuming fails

- **WHEN** a browser network error prevents a chat send or resume from receiving a response
- **THEN** the message identifies the operation and states that no HTTP response was received

#### Scenario: A reply disconnects

- **WHEN** a browser network error interrupts reading the reply
- **THEN** the message identifies the stream read and received HTTP status
- **AND** deliberate cancellation and provider error events retain their existing handling
