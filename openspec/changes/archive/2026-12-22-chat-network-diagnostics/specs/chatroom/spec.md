## ADDED Requirements

### Requirement: Web chat network diagnostics

The web Session SHALL show and copy transient browser network failure details including the operation, failure stage, UTC time and elapsed time without including chat identifiers or request content.

#### Scenario: Sending or resuming fails

- **WHEN** a browser network error prevents a chat send or resume from receiving a response
- **THEN** the message identifies the operation and states that no HTTP response was received

#### Scenario: A reply disconnects

- **WHEN** a browser network error interrupts reading the reply
- **THEN** the message identifies the stream read and received HTTP status
- **AND** deliberate cancellation and provider error events retain their existing handling
