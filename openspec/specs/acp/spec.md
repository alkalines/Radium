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

### Requirement: Sandbox execution is a signed per-agent backend chosen per session, host is the default

An ACP agent definition MAY declare a Docker Sandboxes backend (kit/image, in-sandbox launch command, network allowlist) in its owner-signed authorization, beside its host launch line. Absent the declaration the agent spawns on the host exactly as today. Where declared, the picker SHALL offer the sandbox form as a distinct entry, and the chosen backend SHALL be signed into the session binding. Changing the sandbox block SHALL apply to new spawns only.

#### Scenario: Existing definition unchanged

- **WHEN** a stored definition has no sandbox declaration
- **THEN** its agent spawns on the host with the same command resolution, environment filtering, and path policy as before this change, and its stored signature still verifies

#### Scenario: Owner chooses the sandbox form for a new session

- **WHEN** a definition carries both launch lines and the owner starts a session from its sandbox picker entry on a Worker reporting sandbox availability
- **THEN** the session binding names the sandbox backend and that session's agent runs inside a sandbox, while a session started from the host entry of the same agent runs on the host

#### Scenario: Backend switch does not move a live session

- **WHEN** the owner saves a definition with a changed sandbox block while a session is mid-turn
- **THEN** the running turn finishes on the process and containment it started with and the next spawn uses the saved block

#### Scenario: Server cannot substitute the backend

- **WHEN** a relayed binding names a backend the signed definition does not declare, or names host for a sandbox-chosen session
- **THEN** the Worker refuses the session rather than spawning under the substituted containment

### Requirement: Sandboxed spawns speak ACP over sbx exec stdio

For the sandbox backend the Worker SHALL launch the agent with `sbx exec -i` (interactive stdio, no TTY) bound to a per-session sandbox, passing only policy-allowed definition env explicitly, and the ACP connection SHALL behave identically to a host spawn. The agent command SHALL be resolved inside the sandbox, never by executing host binaries through it. Availability probing for a sandbox agent SHALL run against an ephemeral sandbox and SHALL NOT fall back to probing the host binary.

#### Scenario: ACP session inside the sandbox works like a host session

- **WHEN** a sandboxed agent is prompted, asks permission, and streams updates
- **THEN** viewers see the same frames and answer the same interactions as for a host agent, with no protocol difference

#### Scenario: Host binary is not the in-sandbox command

- **WHEN** a definition's host command exists on the Worker but the sandbox image has no such binary
- **THEN** the spawn fails reporting the in-sandbox command missing, rather than running the host binary

### Requirement: Sandbox lifecycle follows the session lifecycle

The Worker SHALL create a session's sandbox on first spawn with the session directory mounted at its real absolute path, SHALL reuse it across warm restarts and idle-stop/respawn of that session, and SHALL remove it when the session is closed/deleted terminally. Radium-owned sandboxes MUST be scoped per Worker, and unbound ones found at startup SHALL be removed.

#### Scenario: Edits land in the real folder

- **WHEN** a sandboxed agent edits a file under its mounted session directory
- **THEN** the change is visible in that directory on the host, and writes outside the mount do not persist on the host

#### Scenario: Session delete removes its sandbox

- **WHEN** an ACP session bound to a sandbox is deleted
- **THEN** the Worker removes that sandbox (and its private environment) and a later session starts from a fresh sandbox

#### Scenario: Orphan from a crashed Worker is cleaned up

- **WHEN** a Worker starts and finds one of its own Radium-owned sandboxes bound to no live session
- **THEN** it removes the orphan instead of leaving a microVM running unattended, and sandboxes it did not create are left untouched

### Requirement: No silent downgrade from sandbox to host

When a session requires the sandbox backend and `sbx` is missing, too old, cannot create the sandbox, or the in-sandbox command is absent, spawning SHALL fail with a fixed explicit reason shown in the agent/session state. The Worker MUST NOT fall back to host execution for such a session under any automatic path, including probing.

#### Scenario: Worker without sbx refuses honestly

- **WHEN** the owner prompts a sandbox session on a Worker with no `sbx` installed
- **THEN** the turn fails naming the missing sandbox capability and no host process is spawned

#### Scenario: Host-backend agents are unaffected on the same Worker

- **WHEN** the same Worker without `sbx` is asked to run a host-backend agent
- **THEN** it spawns normally, since only sandbox-required sessions depend on `sbx`

### Requirement: Host credentials never enter the sandbox

For the sandbox backend the Worker SHALL NOT place its identity keys, access tokens, `RADIUM_*` values, or the Worker Gateway key into the sandbox environment or launch arguments. A Gateway-profile sandboxed agent SHALL reach the Gateway only through the sandbox credential binding/network policy the definition declares, or fail explicitly; sandbox network access SHALL default to deny with only definition-allowed hosts reachable.

#### Scenario: Gateway key stays on the host

- **WHEN** a Gateway-profile agent runs sandboxed
- **THEN** the key value is not present in the sandbox environment, and the agent either authenticates via the declared binding or the spawn fails with a fixed reason

#### Scenario: Denied network stays denied

- **WHEN** a sandboxed agent tries to reach a host its definition did not allow
- **THEN** the sandbox network policy blocks it and the blockage is visible as a connection failure, not routed around

### Requirement: The host backend is never called a sandbox

Host-backend execution SHALL be described (settings, reports, docs) as running on the Worker host under path-policy confinement to the session directory — explicitly not an OS sandbox — wherever the backend is shown. Only the Docker Sandboxes backend MAY be labelled sandboxed, and then only for sessions actually running inside one.

#### Scenario: Honest labelling in settings

- **WHEN** the owner views an agent configured for host execution
- **THEN** the UI states it runs on the host (not sandboxed), and does not offer it the sandbox's isolation claims

### Requirement: A Gateway profile can be established by provider redirect over ACP

A Gateway-enabled definition without env rows SHALL offer `<Name> · Gateway` under existing access rules when the agent advertises compatible ACP providers. Compatibility SHALL depend on protocol and request flow, never agent name or ACP version alone.

#### Scenario: An agent advertises a verified Interactions protocol

- **WHEN** an eligible definition without env rows reports a verified stateless Gemini Interactions protocol and the live provider still supports it
- **THEN** the Gateway profile is available and the agent discovers models and sends successive prompts through the Gateway under the Worker key

#### Scenario: Model family alone does not qualify a provider

- **WHEN** a definition without env rows reports only an unverified protocol that lists Gemini models
- **THEN** the picker offers no redirect profile even if the Gateway serves those models

#### Scenario: Live capabilities differ from the report

- **WHEN** the reported protocol qualified for redirect but the live provider list no longer offers a compatible protocol
- **THEN** launch fails explicitly before session creation without a native retry

### Requirement: Redirect credentials stay in authentication headers

Before the first session the Worker SHALL set the provider's Gateway base URL and send its key only in authentication headers, including `Authorization` for `openai` and `anthropic`. Redirect headers MUST NOT be logged, persisted or copied into URLs, launch arguments or the agent environment.

#### Scenario: Codex session runs through the Gateway by redirect

- **WHEN** an owner starts a Gateway-profile session for a definition whose Worker reports a providers-capable agent supporting `openai`
- **THEN** the Worker sets that provider to the Gateway Responses base URL with the Worker key as a header before creating the session, the agent's model calls arrive at the Gateway under the Worker's key, and no Gateway secret appears in the agent process environment

#### Scenario: Unsupported protocol is not offered

- **WHEN** a reported agent advertises providers but supports only protocol types the Gateway does not serve
- **THEN** no redirect Gateway entry is offered for it (env-template definitions still work exactly as before)

#### Scenario: Redirect failure never falls back to the native provider

- **WHEN** `providers/set` fails, the agent rejects the configuration, no listed provider supports a Gateway protocol, or a required provider supports no Gateway protocol
- **THEN** the spawn fails with a fixed explicit reason shown in the session state, and the agent makes no model calls under its native credentials for that session

#### Scenario: Sandboxed redirect keeps the key out of the environment

- **WHEN** a Gateway-profile session runs on the sandbox backend for a providers-capable agent without Gateway env rows
- **THEN** the provider is configured over the in-sandbox ACP connection with the Worker key in its headers, the key never appears in the sandbox environment or launch arguments, and the Gateway host is reachable under the sandbox network policy; an env-template Gateway sandbox session still fails with the fixed credential-binding reason when no binding is declared

### Requirement: Agents without the providers capability keep the env-template profile

An agent that does not advertise the providers capability, or a definition with Gateway env rows, SHALL use the existing environment-template Gateway profile unchanged: placeholders expanded on the Worker, the same availability rules, and the same stored-signature verification. Availability probing SHALL NOT call `providers/set` with a real Gateway key; a probe may at most list providers. The current ACP protocol negotiation is unchanged by this requirement.

#### Scenario: Env-template agent unaffected

- **WHEN** a Gateway-profile session starts for an agent without the providers capability
- **THEN** its environment is expanded from the definition's Gateway env exactly as before, and its stored signature still verifies

#### Scenario: Probing does not configure the real Gateway

- **WHEN** the Worker probes a providers-capable agent for availability
- **THEN** no `providers/set` carrying the Gateway key is sent during the probe, and the agent is not redirected to the Gateway by probing alone

### Requirement: A Gateway-profile draft can choose its model before the first prompt

A new Gateway-profile session draft SHALL offer the workspace's Gateway models in the model selector. The chosen model SHALL be applied to the agent before the first prompt runs, including when the agent's live choice values are provider-prefixed forms of the Gateway slug. A native-profile draft SHALL keep using the agent's reported defaults exactly as before.

#### Scenario: Gateway draft lists Gateway models

- **WHEN** the owner opens a new session for an agent's Gateway profile in a workspace with Gateway models
- **THEN** the model selector lists those Gateway models with the first as the starting value, and changing the selector records a draft choice

#### Scenario: Draft choice is applied before the first turn

- **WHEN** a Gateway draft with a chosen model sends its first prompt
- **THEN** the agent receives that model selection before the prompt, even when its live choice value is the provider-prefixed form of the chosen slug, and the first turn runs on the chosen model

#### Scenario: Native draft unchanged

- **WHEN** the owner opens a new session for an agent's native profile
- **THEN** the model selector lists the agent's reported native models and draft choices apply by exact value as before

### Requirement: Each turn retains its own model attribution

Chatroom SHALL label each assistant message with the model explicitly reported for its turn, falling back to the model selected at dispatch. The details SHALL distinguish a selection from a reported model. Changing the session model afterwards MUST NOT change earlier messages' labels. A turn with no recorded model SHALL show no model label.

#### Scenario: An agent reports a different model

- **WHEN** the turn starts with model A selected and the agent explicitly identifies model B for that turn
- **THEN** the completed turn identifies B as reported and a later session update cannot overwrite it

#### Scenario: Model change does not relabel earlier messages

- **WHEN** a session runs one turn on model A, the owner switches the session to model B, and another turn runs
- **THEN** the first turn's messages still label model A and the second turn's messages label model B

#### Scenario: Provider display prefix is not shown in model names

- **WHEN** the agent's choice display name carries its routing provider first (e.g. `Radium Gateway / Model A` for choice `radium/model-a`)
- **THEN** the model selector and the per-turn label show only the model part (`Model A`), never the provider segment

#### Scenario: Replayed history without a recorded model shows no label

- **WHEN** a session's history is replayed after a Worker restart without a reported or recorded model
- **THEN** those messages show no model label, while subsequent live turns retain their own attribution

### Requirement: Reasoning choices follow the active model

Native and Gateway sessions SHALL preserve the agent's reasoning choice labels, order and exact values for the active model. Chatroom MUST NOT invent levels or offer unconfirmed choices from another profile or model. It SHALL hide the control when no applicable choices exist.

#### Scenario: A model exposes custom reasoning values

- **WHEN** an agent offers `Minimal`, `XHigh` and `Max` with values `minimal`, `xhigh` and `custom/max` in that order
- **THEN** the selector displays those labels in order and selecting `Max` sends `custom/max` unchanged

#### Scenario: A model switch replaces the choices

- **WHEN** a switch from A to B replaces A's choices with B's choices and a late response for A arrives
- **THEN** only B's choices and confirmed value remain visible, and an absent reasoning option hides the control

#### Scenario: First prompt depends on two explicit selections

- **WHEN** a draft requests a model and reasoning level
- **THEN** the agent confirms the model first, the level is checked against the refreshed choices and the prompt runs only after both selections are confirmed

#### Scenario: Requested reasoning is unavailable

- **WHEN** the agent rejects, removes or substitutes an explicitly requested level before dispatch
- **THEN** the dependent prompt stays unsent, its text remains available and Chatroom explains the mismatch so the user can choose again

#### Scenario: An older agent offers no reasoning control

- **WHEN** the agent offers no reasoning choices and the user requests no level
- **THEN** the prompt runs with the agent default without a reasoning configuration request

### Requirement: Chatroom preserves measured ACP turn details

Chatroom SHALL show available reasoning selection, elapsed interaction time, time to first assistant text (TTFT), input and output token counts and tokens per second (TPS) for each completed assistant turn. It SHALL distinguish Worker observations from upstream measurements and MUST NOT infer missing values from other turns or session totals.

#### Scenario: A streamed turn has comparable measurements

- **WHEN** the Worker dispatches a prompt, sees a thought at 100 ms and first assistant text at 400 ms, and the turn completes at 3 seconds with 20 input tokens and 60 output tokens over 2 seconds of reported generation
- **THEN** details show Worker TTFT of 400 ms, elapsed time of 3 seconds, 20 input tokens, 60 output tokens and reported-generation throughput of 30 tokens per second

#### Scenario: A tool loop has no matching generation duration

- **WHEN** a turn includes permission waits and several assistant segments but reports only aggregate output tokens
- **THEN** elapsed time includes the waits, the output count appears once and no model TPS is inferred from the interaction duration

#### Scenario: Partial or missing measurements

- **WHEN** a turn has no assistant text, no turn usage or no positive matching generation interval
- **THEN** the corresponding TTFT, token counts or TPS are unavailable rather than fabricated, and independent valid measurements remain visible

#### Scenario: History survives reconnect and configuration changes

- **WHEN** the user changes model and reasoning level, reconnects and loads an earlier retained turn
- **THEN** its original selection and measurements appear once for that turn, and older messages without recorded details do not inherit them

#### Scenario: An interrupted turn precedes a new prompt

- **WHEN** a turn fails or is cancelled before completion and another prompt starts
- **THEN** the interrupted turn is not presented as a completed generation and its timing and counters do not carry into the next turn
