# Worker Backend — Delta (worker-reenroll)

## MODIFIED Requirements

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

## ADDED Requirements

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
