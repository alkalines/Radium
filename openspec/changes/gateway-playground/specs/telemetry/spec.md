# Telemetry spec delta

## ADDED Requirements

### Requirement: Capture records Playground calls through the normal workflow

Playground decisions and embeddings calls SHALL be captured through the normal Gateway workflow — session-derived workspace, owner attribution, workspace record flags, full inputs/outputs (vectors and assets included) when opted in — whenever telemetry is enabled, and SHALL NOT be captured when disabled. No playground-specific path SHALL write telemetry or usage records outside the normal service hooks.

#### Scenario: Enabled capture records the playground call

- **WHEN** the owner sends a decisions question from the Playground with telemetry enabled and input/output recording on
- **THEN** the owner can open the sealed captured request through the telemetry reads, and the call's usage row appears in Gateway Logs through normal settlement

#### Scenario: Disabled telemetry records nothing to capture

- **WHEN** the owner sends a Playground call with telemetry disabled
- **THEN** no telemetry request exists for it, exactly as for an HTTP call under a capture-disabled key
