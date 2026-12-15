# Telemetry spec delta

## ADDED Requirements

### Requirement: Harness connector privacy

Harness calls SHALL follow workspace capture settings with the acting user and originating chat and preserve personal chat privacy.

#### Scenario: Member runs a private embedding

- **WHEN** a member embeds text from a personal chat with recording enabled
- **THEN** the owner's telemetry reads do not disclose that request or response

### Requirement: Capture records Playground calls through the normal workflow

Playground decisions, extractions and embeddings calls SHALL be captured through the normal Gateway workflow — session-derived workspace, owner attribution, workspace record flags, full inputs/outputs (vectors and assets included) when opted in — whenever telemetry is enabled, and SHALL NOT be captured when disabled. No playground-specific path SHALL write telemetry or usage records outside the normal service hooks.

#### Scenario: Enabled capture records the playground call

- **WHEN** the owner sends a decisions question from the Playground with telemetry enabled and input/output recording on
- **THEN** the owner can open the sealed captured request through the telemetry reads, and the call's usage row appears in Gateway Logs through normal settlement

#### Scenario: Disabled telemetry records nothing to capture

- **WHEN** the owner sends a Playground call with telemetry disabled
- **THEN** no telemetry request exists for it, exactly as for an HTTP call under a capture-disabled key

#### Scenario: Temporary affects cloud history only

- **WHEN** an owner sends a temporary request
- **THEN** the same workspace capture and usage rules apply as for a saved generation
