# Telemetry

## Purpose

Owner-only gateway request capture: canonicalization/fingerprinting,
deduplicated blob/node/request storage, privacy-filtered reads, retention
and GC, and OTLP/webhook export. Capture is operational telemetry — owner
audit support is a product goal, not permission to bypass chat privacy.
Request capture, operational logging, and analytics are separate concerns.

## Requirements

### Requirement: Capture never alters the request path

Capture SHALL start inside `createCompletion` (config errors captured too)
and finish on every exit path; inputs are hashed without DB access and the
ingest is one transaction retried up to 3 times on a lost insert race. Every
capture failure is swallowed with a fixed log message.

#### Scenario: Capture failure cannot break a completion

- **WHEN** telemetry ingest throws during a gateway completion
- **THEN** the client still receives its response unchanged

### Requirement: Content is sealed or absent, never plaintext

Request content SHALL be sealed to the owner key of the current epoch (one capsule per request, AAD byte-identical to Convex); with no owner key, only fingerprints are stored. Chatroom turns SHALL record content only when the owner enables the Chatroom recording switch, and then use the workspace record flags; otherwise only fingerprints, timing and usage are kept. Title generation is not captured. Envelopes are `bytea` columns.

#### Scenario: Fingerprint-only without an owner key

- **WHEN** a workspace has no owner key at capture time
- **THEN** the request is stored as fingerprints with no content blobs

#### Scenario: Chatroom recording switch off by default

- **WHEN** a Chatroom turn completes in a workspace whose stored telemetry settings predate the Chatroom recording switch
- **THEN** the request carries `records_inputs=false` and `records_outputs=false` and no content blobs are stored, even when input/output recording is on for Gateway traffic

#### Scenario: Chatroom recording switch on

- **WHEN** the owner enables the Chatroom recording switch (with input/output recording on) and a Chatroom turn completes
- **THEN** the request's content blobs are sealed to the current owner key and the owner can open them through the telemetry reads

#### Scenario: Switch on does not widen read visibility

- **WHEN** the Chatroom recording switch is on and a member's personal-chat turn completes
- **THEN** the owner still cannot read that request through telemetry reads or exports, exactly as with the switch off

### Requirement: Reads are owner-only and privacy-filtered

Telemetry and usage reads SHALL apply the chat-visibility predicate
(`visibleIn`): the owner sees captured requests; members and other users do
not see requests belonging to chats they cannot read. Keyset pagination on
`(started_at, id)`; the message chain is one recursive CTE.

#### Scenario: Member does not see the owner's captured request

- **WHEN** capture is on and a member opens Gateway → Telemetry
- **THEN** the owner's request is absent from their view

### Requirement: Privacy mode hides content and error text

Privacy-mode destinations SHALL receive metadata only — no content, and
error/attempt text hidden. Their deliveries are enqueued inside the ingest
transaction only when such a destination exists; content destinations send
from memory after commit with a bounded wait, and a slow destination never
blocks the response path beyond that bound.

#### Scenario: Privacy destination receives metadata only

- **WHEN** a privacy-mode OTLP destination is configured and a request is captured
- **THEN** the receiver gets trace metadata attributes and stored headers, but no prompt/output/error text

### Requirement: Retention and GC are set-based

Retention SHALL be one `DELETE` per workspace; garbage collection is a
per-workspace SQL mark-and-sweep (nodes reachable from requests, their
blobs, request blobs, tools of live toolsets), enqueued in the deleting
transaction with a daily sweep for cascade-only deletions. Request→node/blob
FKs are `NO ACTION` under the telemetry-writes advisory lock.

#### Scenario: Deleted request's blobs are collected

- **WHEN** a request is deleted and GC runs for the workspace
- **THEN** blobs reachable only from that request are removed and shared blobs survive

### Requirement: Fingerprints are derived per workspace

The telemetry fingerprint key SHALL be derived (HKDF, info
`radium/v1/telemetry-hash`, salt = workspace) from `BETTER_AUTH_SECRET`.
Imported Convex trees therefore do not deduplicate against new requests —
accepted, documented behavior.

#### Scenario: Imported tree does not false-deduplicate

- **WHEN** the same prompt is sent to an imported workspace after cutover
- **THEN** it is captured as a new request rather than merging with the imported Convex tree

### Requirement: Destinations are capped and write-only

Export destinations SHALL be capped at 20 per workspace under an advisory
lock; destination headers are write-only Secret Store rows.

#### Scenario: Cap enforced

- **WHEN** an owner tries to create a 21st destination
- **THEN** the request is refused until one is removed
