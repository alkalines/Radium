# Telemetry spec delta

## MODIFIED Requirements

### Requirement: Content is sealed or absent, never plaintext

Request content SHALL be sealed to the owner key of the current epoch; with no owner key, only fingerprints are stored. Chatroom turns SHALL record content only when the owner enables the Chatroom recording switch, and then use the workspace record flags; otherwise only fingerprints, timing and usage are kept. Title generation SHALL be captured through that same chat-attributed workflow instead of bypassing capture. Envelopes are `bytea` columns.

#### Scenario: Fingerprint-only without an owner key

- **WHEN** a workspace has no owner key at capture time
- **THEN** the request is stored as fingerprints with no content blobs

#### Scenario: Chatroom recording switch off by default

- **WHEN** a Chatroom turn completes in a workspace whose stored telemetry settings predate the Chatroom recording switch
- **THEN** the request carries `records_inputs=false` and `records_outputs=false` and no content blobs are stored, even when input/output recording is on for Gateway traffic

#### Scenario: Chatroom recording switch on

- **WHEN** the owner enables the Chatroom recording switch (with input/output recording on) and a Chatroom turn completes
- **THEN** the request's content blobs are sealed to the current owner key and the owner can open them through the telemetry reads

#### Scenario: Title capture follows the turn's flags and visibility

- **WHEN** a title is generated for a member's personal chat while capture and Chatroom recording are on
- **THEN** the title request is captured chat-attributed under the same flags as the turn, and the workspace owner still cannot read it through telemetry reads or exports

#### Scenario: Switch on does not widen read visibility

- **WHEN** the Chatroom recording switch is on and a member's personal-chat turn completes
- **THEN** the owner still cannot read that request through telemetry reads or exports, exactly as with the switch off
