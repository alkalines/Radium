# E2EE

## Purpose

End-to-end encryption key authority: identities, workspace keys/epochs,
grants, rosters, invites, join requests, device recovery, chat keys, and the
wire rules (base64url bytes, epoch-ms timestamps, error-code mapping). The
server stores sealed material only; it never holds plaintext chat content.

## Requirements

### Requirement: Identity writes run inside the sign-up transaction

OPAQUE payload hooks SHALL write within the plugin's own sign-up transaction
(shared via the transaction publisher, because hook writes on another
connection cannot see the uncommitted user row and would not roll back).
Commit/activate lock the user row; there is at most one active identity per
user (partial unique index).

#### Scenario: Failed sign-up leaves no identity

- **WHEN** sign-up fails after the OPAQUE hook ran
- **THEN** no orphan identity row remains

### Requirement: Every key write is serialized on the workspace row

Workspace-key writes SHALL lock the workspace row (`lockWorkspace`), and
chat-key writes also the chat row — the explicit SQL replacement for Convex
OCC. Grants are unique per `(workspace, user, epoch, purpose)`.

#### Scenario: Concurrent grant writes

- **WHEN** two clients write grants for the same tuple concurrently
- **THEN** exactly one grant row exists afterwards and neither write corrupts the epoch

### Requirement: Every chat is end-to-end encrypted from creation

Chats SHALL be created unbound (epoch 1) and immediately rotated to a bound
epoch 2 whose AAD includes the chat ID; `e2ee_id` and `key_epoch` are
`NOT NULL`. No plaintext title, queue, or message columns exist. AAD table
names stay the Convex protocol constants (`aisdk_chats`, `chat_messages`, …).

#### Scenario: New chat cannot be read without keys

- **WHEN** a fresh chat is created by an account without keys
- **THEN** chat creation is refused rather than storing plaintext

### Requirement: Device recovery offers are single-use

Recovery offers SHALL live in Valkey with TTL equal to the offer lifetime
and be taken with `GETDEL`, so an offer can be redeemed exactly once.

#### Scenario: Replay of a redeemed offer

- **WHEN** a recovery offer is presented a second time
- **THEN** it is refused as absent or expired

### Requirement: Trust stores are compare-and-set

Trust-store updates SHALL detect concurrent modification and answer
`CONFLICT` instead of silently overwriting.

#### Scenario: Stale trust store write

- **WHEN** two devices write the trust store from the same base revision
- **THEN** the second write fails with `CONFLICT`

### Requirement: Provisioning material is validated, not trusted

Bootstrap, forged capsules/envelopes, roster rules, re-grants, invites, and
phrases SHALL be validated server-side (capsule + envelope shape, size caps,
epoch currency). Invalid key material answers `BAD_REQUEST` with the fixed
message "Invalid encryption keys.".

#### Scenario: Forged workspace material

- **WHEN** a bootstrap payload contains malformed sealed material
- **THEN** the request is refused and no epoch is created

### Requirement: Wire format is base64url with epoch-ms timestamps

Bytes SHALL cross the API as base64url strings both ways; timestamps SHALL
be epoch milliseconds. Rows carry no `_id` (join requests carry `id`), and paged
wrap listing uses wrap-id cursors.

#### Scenario: Client round-trip through tRPC

- **WHEN** the web crypto client fetches wraps and decodes them
- **THEN** bytes and timestamps match what was sealed, with no Convex value types involved
