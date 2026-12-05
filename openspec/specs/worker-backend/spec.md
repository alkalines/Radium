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
browser with the pairing secret, against the `SITE_URL` origin. There is no
plaintext/keyless path and no `--allow-plaintext`. Without issuer keys
(`WORKER_AUTH_PRIVATE_JWK` + `WORKER_AUTH_JWKS`, both or neither), enrollment
and `worker.auth.*` answer `PRECONDITION_FAILED`.

#### Scenario: Enrollment without issuer keys

- **WHEN** an owner tries to create an enrollment on a server with no Worker issuer configured
- **THEN** the request fails with `PRECONDITION_FAILED` instead of issuing an unverifiable identity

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
