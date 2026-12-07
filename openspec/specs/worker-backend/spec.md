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

`workerProcedure` SHALL re-read worker + workspace in one statement per call
(revocation immediate). Access tokens live 5 minutes; the Worker's single
socket carries the JWT in `connectionParams`, is registered, and closes with
`4401` on expiry or revocation (bus `worker:revoked`, every process).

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
