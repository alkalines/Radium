# Worker Backend

## Purpose

Server side of machine Workers (`packages/worker` execution host): enrollment
and pairing, machine authentication (challenge/complete, ES256 JWT),
presence, sealed task dispatch, the per-Worker downlink, Project folders,
and Worker Gateway keys. A machine's model endpoint and its Worker execution
capabilities are separate concerns; machine functions use verified
`ctx.worker`, never browser-session auth.

## Requirements

### Requirement: Enrollment is sealed-only

Workers SHALL enroll with a v3 setup code (`radium-worker-v3.`) built in the
browser with the pairing secret, against the `SITE_URL` origin, or re-enroll
an existing Worker with a v4 setup code (`radium-worker-v4.`) bound to that
Worker (see the re-enrollment requirements below). There is no
plaintext/keyless path and no `--allow-plaintext`. Without issuer keys
(`WORKER_AUTH_PRIVATE_JWK` + `WORKER_AUTH_JWKS`, both or neither), enrollment
and `worker.auth.*` answer `PRECONDITION_FAILED`.

#### Scenario: Enrollment without issuer keys

- **WHEN** an owner tries to create an enrollment on a server with no Worker issuer configured
- **THEN** the request fails with `PRECONDITION_FAILED` instead of issuing an unverifiable identity

### Requirement: Re-enrollment rotates an existing Worker's key under owner authority

When a Worker completes a re-enrollment with a fresh key, the server SHALL rotate that Worker's stored key material in the enrollment transaction, bump its identity epoch, and return the same Worker ID; proofs or tokens under the previous key SHALL stop working, and chat selections, project folders, and history bound to the Worker ID SHALL remain bound to it.

#### Scenario: Fresh key replaces the old key under the same Worker ID

- **WHEN** the owner creates a re-enrollment code for an active Worker and that Worker's machine completes setup with a fresh keypair
- **THEN** the setup result names the same Worker ID with a new key selector and a bumped identity epoch, and machine calls authenticated with the previous key are refused

#### Scenario: Completion retry with the same key and request returns the same identity

- **WHEN** a completed re-enrollment is retried with the same request ID and key that completed it
- **THEN** the same identity is returned and the key is not rotated again

#### Scenario: A different key cannot complete a finished re-enrollment

- **WHEN** a second machine presents a different key against an already-completed re-enrollment code
- **THEN** completion is refused and the Worker's current key is unchanged

### Requirement: Re-enrollment codes are owner-only, single-Worker, and short-lived

Re-enrollment codes SHALL be created only by the workspace owner, only for an active Worker of that workspace, and SHALL expire and revoke like enrollment codes; a code minted for one Worker or workspace SHALL NOT rotate any other Worker.

#### Scenario: Non-owner cannot mint a re-enrollment code

- **WHEN** a workspace member tries to create a re-enrollment code for a Worker
- **THEN** the request is refused and no code is issued

#### Scenario: Revoked Worker cannot be re-enrolled

- **WHEN** the owner tries to create a re-enrollment code for a revoked Worker
- **THEN** the request is refused

#### Scenario: Expired or revoked code cannot rotate a key

- **WHEN** a machine completes setup-proof against an expired or revoked re-enrollment code
- **THEN** completion is refused and the Worker's key and epoch are unchanged

### Requirement: Setup with a re-enrollment code replaces stale local state

`worker setup` given a v4 re-enrollment code SHALL discard a previous-backend local state and a local state whose credential is missing, then enroll the fresh key; a v3 setup code against such a state SHALL keep refusing exactly as today.

#### Scenario: Previous-backend state is replaced by re-enrollment setup

- **WHEN** a machine with a previous-backend state file runs setup with a valid v4 code naming its existing Worker
- **THEN** setup discards the old state, enrolls the fresh key under the same Worker ID, and pairs as a normal setup does

#### Scenario: V3 setup against previous-backend state still refuses

- **WHEN** a machine with a previous-backend state file runs setup with a v3 code
- **THEN** setup refuses with the previous-backend guidance and writes no new state

### Requirement: Machine auth is verified on every call

`workerProcedure` SHALL re-read worker + workspace in one statement per call (revocation immediate). Access tokens live 5 minutes and travel in the Worker's socket `connectionParams`. Near expiry the server SHALL ask the Worker to replace its socket with a fresh-token one without dropping subscriptions; if replacement has not completed by expiry the socket closes with `4401`, and revocation closes it with `4401` on the bus event in every process.

#### Scenario: Token rotation without a disconnect

- **WHEN** a connected Worker's access token is near expiry and it can obtain a fresh token
- **THEN** its downlink subscription moves to the fresh-token socket without the Worker reporting disconnected, and presence, tasks, and host consumers are never gated by the rotation

#### Scenario: Rotation that cannot complete still ends at expiry

- **WHEN** a Worker cannot obtain a fresh token as its socket token expires
- **THEN** the old socket closes with `4401`, the Worker retries reconnecting with backoff, and no call succeeds on the expired token

#### Scenario: Revocation cuts access on the next call

- **WHEN** an owner revokes a Worker whose socket is open
- **THEN** its socket closes and later calls are refused

### Requirement: Challenges are single-use and short-lived

Auth challenges SHALL be Valkey keys (60 s TTL) taken with `GETDEL` only
after the proof verifies; replayed challenges fail.

#### Scenario: Replayed challenge proof

- **WHEN** a completed challenge proof is submitted again
- **THEN** it is refused

### Requirement: Tasks are sealed, CAS-transitioned, receipted

Task transitions SHALL be one compare-and-set per step (`sent→processing`
under a claim id, `complete` at the expected revision) with unique
`(workspace, worker, requestId)`. Receipts (`worker_chat_calls`) are unique
per `(chat, tool call, stage)` and acknowledge completions retried after the
task was pruned. Unsigned Bash commands are refused.

#### Scenario: Retried completion after pruning

- **WHEN** a Worker retries a completion whose task row was already pruned
- **THEN** the receipt acknowledges it without re-executing or duplicating the tool call

### Requirement: The downlink is notice-driven

The per-Worker downlink SHALL carry notices (`tasks`, `trust`, `gateway`,
`worker`, plus ACP's) on topic `worker:{id}`; on each notice the Worker
re-reads that state (plus a 30 s task poll). A turn waiting on a task is
woken over the bus with a 5 s re-read.

#### Scenario: Approval wakes a waiting turn

- **WHEN** a user approves a Bash call in Chatroom
- **THEN** the waiting turn wakes via the downlink/bus and returns the Worker's output without polling tight loops

### Requirement: Presence and temp directory survive offline gaps

Presence SHALL be a Valkey key expiring with the online window; the Worker's
temp directory is a column written only when it changes, so offline Workers
still resolve a directory for chats.

#### Scenario: Offline Worker still gives a directory

- **WHEN** a chat selects a Worker that is currently offline
- **THEN** the chat still resolves the Worker's last known temp directory

### Requirement: Project folders and selection are owner-controlled

`project_folders (project_id, worker_id, directory, is_default)` SHALL have
foreign keys to both sides, owner-only writes, and folder lists returned to
the owner only. Chat Worker selection/grant follows the same owner rules.

#### Scenario: Member cannot enumerate folders

- **WHEN** a member lists a project's Worker folders
- **THEN** the folders are not returned to them

### Requirement: Rosters certify only active Workers

Worker key publication and roster certification SHALL bind to the active
identity scope: rosters may not certify revoked Workers, and `workerKeys`
identities are scoped to the workspace's certified set.

#### Scenario: Revoked Worker dropped from roster

- **WHEN** a browser syncs rosters after a Worker is revoked
- **THEN** the Worker no longer appears in any roster and its keys stop being trusted

### Requirement: Sandbox capability is reported, never required

The Worker SHALL report Docker Sandboxes availability (present/absent and version, and whether a native sandbox kit is configured or the built-in default applies) beside its presence report and its ACP agent reports, based only on detecting the installed `sbx` CLI. Absence SHALL be a normal reported state that changes nothing for enrollment, presence, tasks, host chats, or host-backend agents, and detection MUST NOT install, update, sign in to, or download anything for Docker Sandboxes.

#### Scenario: Capability reported on connect

- **WHEN** a Worker with a supported `sbx` installed connects and reports presence and agent availability
- **THEN** the reports include sandbox available with its version, and sandbox-required definitions and chats become available on that Worker

#### Scenario: No sbx, Worker unaffected

- **WHEN** a Worker without `sbx` connects
- **THEN** it reports sandbox unavailable, enrolls/pairs/heartbeats normally, and its host-backend agents and chats keep running

#### Scenario: Too-old sbx is unavailable, not partially honoured

- **WHEN** the installed `sbx` predates the version the sandbox backend requires for explicit environment passing
- **THEN** the Worker reports sandbox unavailable with the fixed too-old reason and never passes credentials through an older mechanism

### Requirement: Sandboxes are Worker-owned child processes, not a new server surface

Sandbox creation, `sbx exec` attachment, and removal SHALL be executed locally by the Worker as owned child processes (bounded diagnostics, stop/timeout cleanup, no server credentials in argv beyond policy-allowed explicit env). This change SHALL add no inbound Worker listener, no downlink notice, and no server-side sandbox table or job.

#### Scenario: Server compromise cannot reach the sandbox directly

- **WHEN** the server relays ordinary ACP commands or sealed tasks for a sandboxed session
- **THEN** the Worker acts only via its existing verified ACP and sealed-task paths, and no new server-to-sandbox control channel exists to abuse

### Requirement: Native sealed tasks execute inside the sandbox when the chat selects it

When a native selection names sandbox execution, the Worker SHALL perform its file mutations and Bash inside a per-(chat, directory) sandbox mounted at the real path, SHALL refuse signed-target mismatches, and SHALL apply a preview only in its staging sandbox. Preview/path computation MAY stay host-side (it writes nothing). Sandbox Bash SHALL NOT retain shell state between calls. The sandbox SHALL be removed on idle expiry, backend flip, shutdown (best-effort), and startup cleanup.

#### Scenario: Sandboxed edit lands in the real folder and nowhere else

- **WHEN** the built-in harness applies an approved edit under sandbox execution
- **THEN** the mutation is performed inside the sandbox and is visible in the mounted directory on the host, and a Bash command in the same chat writing outside the mount leaves nothing on the host

#### Scenario: Preview and apply stay in one sandbox

- **WHEN** an edit is previewed and then applied under sandbox execution
- **THEN** both stages run against the same per-(chat, directory) sandbox, and an apply whose signed target differs from the preview's target is refused without writing

#### Scenario: Backend flip ends the old sandbox

- **WHEN** a chat flips from sandbox to host execution and its next task arrives under the host target
- **THEN** the Worker runs that task on the host as signed and removes the session's sandbox instead of leaving it running

### Requirement: No silent downgrade for native tasks either

When a native chat requires sandbox execution and the sandbox cannot be created, removed-and-recreated after a timeout, or reached, or its in-sandbox shell/tooling is missing, the sealed task SHALL fail with a fixed explicit code and no host execution SHALL occur for that call. Two distinct sandbox chats selecting the same directory SHALL NOT share a sandbox.

#### Scenario: Sandbox-required chat on a Worker that lost sbx

- **WHEN** the owner runs a sandbox-target chat whose Worker no longer reports a supported `sbx`
- **THEN** Worker tools fail with the fixed sandbox reason visible as tool results, the turn does not execute those calls on the host, and text-only generation is unaffected

#### Scenario: Host-target chats on the same Worker are unaffected

- **WHEN** the same Worker without `sbx` runs a host-target chat
- **THEN** its file and Bash tools execute on the host exactly as before this change

### Requirement: Machine-metric reports are one-way beside presence

Workers SHALL emit machine-metric snapshots through a machine-authenticated (`ctx.worker`) report procedure alongside the existing advisory presence heartbeat, independent of it: metrics reports SHALL NOT carry the temp-directory/presence payload, presence SHALL NOT carry metrics, and failure of either SHALL NOT fail the other. No downlink notice SHALL exist for metrics; the server stores what arrives and asks for nothing.

#### Scenario: Metrics failure leaves presence intact

- **WHEN** every metrics collector on a Worker errors for several ticks
- **THEN** presence heartbeats continue, the Worker still counts as online in its window, and no snapshot section claims values that were never measured

#### Scenario: Presence failure leaves sampling intact

- **WHEN** presence reports fail while the connection is otherwise up
- **THEN** local sampling and metric emission continue on their own cadence and recover independently

### Requirement: Sampling never blocks execution consumers

Metric sampling SHALL run off the Worker's task/ACP consumption path with bounded per-tick work, so a slow or hung collector (for example a vendor GPU tool that stalls) cannot delay task claims, Bash execution, edit operations, or ACP frame relay beyond the tick being skipped. A tick that overruns its budget SHALL be skipped, not queued up.

#### Scenario: Stalled GPU probe does not stall tasks

- **WHEN** a GPU probe hangs past its tick budget while a Bash task is claimed
- **THEN** the task still executes and receipts normally, and the hung tick is abandoned rather than replayed

### Requirement: A transient identity-check failure does not flap a verified Worker offline

After `worker.current` verifies this Worker's active identity, a later transiently failed recheck (transport error, timeout, unreadable response) SHALL keep the Worker reporting its last verified state and retry with backoff. A definitive refusal — rejected token, or inactive, foreign, or re-keyed identity — SHALL report disconnected immediately. Per-call server rechecks are unaffected: a Worker the server no longer admits fails its next real call regardless.

#### Scenario: One transient check failure keeps the Worker connected

- **WHEN** a verified, connected Worker fails a single `worker.current` recheck with a transport error and the next recheck succeeds
- **THEN** the Worker never reports disconnected, presence and task consumption are never gated, and no operator-facing disconnect appears

#### Scenario: A refused identity still disconnects at once

- **WHEN** a recheck returns a different Worker id, workspace, or identity epoch, or the server refuses the token on the recheck
- **THEN** the Worker reports disconnected (identity unavailable or verifier-rejected) without waiting for the retry cadence

### Requirement: Socket liveness tolerates brief machine stalls

The Worker connection's liveness checks SHALL tolerate a brief stall on a busy machine (for example while a Local AI scan, a metrics sample, or a claimed task holds the host): a missed or delayed pong inside the tolerance window SHALL NOT by itself drop the connection, while a socket that stays silent well beyond the window is still detected as dead and reconnected. Reconnect retries SHALL back off rather than spin, and shall recover promptly once the server answers again.

#### Scenario: Busy machine does not drop the socket

- **WHEN** the Worker host is busy enough that a pong is delayed past the previous 5-second window but inside the tolerance window
- **THEN** the socket stays open, the downlink keeps delivering, and the Worker keeps reporting connected

#### Scenario: Dead server is still detected and retried

- **WHEN** the server stops answering liveness checks entirely
- **THEN** the Worker detects the dead socket, reports disconnected with the transport reason, and keeps retrying with bounded backoff until the server answers

### Requirement: A returning Worker refreshes presence views without a reload

When a Worker's first presence report arrives after its presence key expired (it was offline past the online window), the server SHALL tell the workspace owner's open tabs to refetch the Worker list through the live invalidation feed, so presence views show the Worker online without a page reload. Steady-state heartbeats inside the window SHALL NOT announce.

#### Scenario: Offline then online again updates without F5

- **WHEN** a Worker is offline past the 60s online window, its presence views read offline, and it reconnects and reports presence
- **THEN** the owner's open tabs refetch the Worker list and show the Worker online, with no manual reload

#### Scenario: Steady-state heartbeats announce nothing

- **WHEN** a connected Worker reports presence every heartbeat while its presence key stays inside the window
- **THEN** no `workers.list` invalidation is announced for those reports, so tabs do not refetch on every beat

#### Scenario: Announcement carries no presence authority

- **WHEN** a presence announcement or refetch updates a view
- **THEN** it changes display state only: dispatch authorization still reads the Worker's enrollment and assignment fresh, never the announced presence

### Requirement: Worker-list surfaces refetch on the heartbeat cadence

Web surfaces reading the Worker list SHALL refetch it on the Worker heartbeat cadence, so a lost live announcement heals within one heartbeat interval instead of waiting for a reload.

#### Scenario: A lost announcement heals on the next poll

- **WHEN** a returning Worker's announcement never reaches an open tab (for example the tab was hidden past the feed's retention, or the announcement was lost)
- **THEN** the tab's next heartbeat-cadence refetch of the Worker list shows the Worker online anyway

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

### Requirement: Skill discovery and reads are sealed, granted, and confined

For chat turns the Worker SHALL support sealed read-class skill discovery and single-resource reads under the standing owner Read grant like `read`. Discovery SHALL be confined to the selected directory's and the user home's skill roots and AGENTS.md locations, return only bounded catalog metadata plus capped AGENTS.md contents, and reject paths resolving outside those roots.

#### Scenario: Granted discovery returns a bounded catalog

- **WHEN** the server requests discovery under a valid standing grant
- **THEN** the Worker returns catalog metadata for valid skills and no file contents beyond the capped AGENTS.md texts

#### Scenario: Discovery never enumerates the home directory

- **WHEN** a discovery request names a path outside the skill and AGENTS.md roots
- **THEN** the Worker refuses it before reading anything

#### Scenario: Sandbox project and Worker user scopes remain distinct

- **WHEN** a sandbox-target chat has a signed Read grant covering both scopes
- **THEN** project skills and project guidance come only from the sandbox, while user skills and user guidance come from the Worker account’s home
- **AND** an unavailable sandbox never causes a host project read

### Requirement: Settings manages Worker skills independently of chats

An owner SHALL be able to manage Worker skills from workspace Settings without creating or selecting a chat. Settings discovery SHALL require short-lived owner-signed permission for the workspace, Worker, scope and target directory and return only bounded catalog and trash metadata. Settings permissions SHALL NOT authorize chat operations, file reads or access to skill bodies or AGENTS.md. Each mutation SHALL require separate approval for the exact action and Worker.

#### Scenario: Owner manages two Workers without a chat

- **WHEN** an owner with no chats lists skills and approves an installation on two Workers
- **THEN** discovery returns metadata only, each Worker requires its own approval and neither operation creates a chat or transcript entry

#### Scenario: Discovery permission is expired or reused outside its scope

- **WHEN** a Settings discovery permission has expired or is presented for another workspace, Worker, scope, directory or operation
- **THEN** the Worker refuses before accessing files or executing a command

### Requirement: Nested instructions stay within the authorized read

The Worker SHALL return bounded nested guidance through the sealed read under the same owner grant, selected directory and execution target as the file. It SHALL skip missing, empty, unreadable or escaping instruction files without failing the requested read. A refused or failed read SHALL yield no guidance.

#### Scenario: Sandbox read encounters an escaping link

- **WHEN** a sandbox file read succeeds but the adjacent `AGENTS.md` resolves outside the selected directory
- **THEN** the read succeeds without the linked instructions and the Worker never consults the host as a fallback

#### Scenario: Read grant is revoked

- **WHEN** a file read is refused because its grant is no longer valid
- **THEN** the Worker reads neither the requested file nor any nested instructions

### Requirement: Skill install and trash are approval-gated sealed mutations

Installing, trashing, or restoring a skill SHALL be a sealed Worker task requiring per-call owner-signed approval over the exact input. Install SHALL run the skills.sh CLI on the Worker with server-constructed arguments, bounded timeout and output, writing only under the target scope root. Trash/restore SHALL move directories only within the scope skills/trash roots.

#### Scenario: Approved install lands in scope

- **WHEN** an owner-approved install targets user scope
- **THEN** the skill exists in a supported user skills directory on that Worker and the receipt reports it

#### Scenario: Unapproved install refuses

- **WHEN** an install request lacks a valid owner approval signature
- **THEN** the Worker executes nothing and reports the refusal

#### Scenario: Claimed tasks are not rerun

- **WHEN** an install task is claimed and its receipt is lost
- **THEN** the Worker does not re-execute it automatically
