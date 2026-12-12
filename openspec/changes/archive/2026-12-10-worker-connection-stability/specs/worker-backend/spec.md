# Worker Backend — Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
