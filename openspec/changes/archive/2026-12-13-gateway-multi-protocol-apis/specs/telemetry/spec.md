# Telemetry spec delta

## ADDED Requirements

### Requirement: Capture records the Messages, Responses, and Interactions surfaces

When capture is enabled for a Gateway key's workspace, Messages, Responses, and Interactions requests SHALL be captured like Chat Completions requests — attempts, timing, usage, status, and fingerprints, beginning before routing and finishing on every exit, never altering the response on failure. Sealed content SHALL follow the existing record flags; these formats store payload blobs without message-node decomposition, and Chat Completions decomposition SHALL be unchanged.

#### Scenario: Responses request captured with attempts and no decomposition promise

- **WHEN** capture is enabled and a Responses request fails over from one provider to another before succeeding
- **THEN** one captured request exists with both attempts in order and the committed usage, readable by the owner, while no chat transcript nodes are fabricated for it

#### Scenario: Capture off means no capture record on any surface

- **WHEN** a key's workspace has capture settings disabled and a Messages request succeeds
- **THEN** no telemetry request is stored for it, exactly as a Chat Completions call behaves today, while its usage row still appears in Gateway Logs

#### Scenario: Authenticated stateful request is refused

- **WHEN** capture is enabled and a validly shaped request asks for unavailable stored conversation state
- **THEN** the refusal is captured with no upstream attempt, respecting recording flags and distinguishing client response ids from provider generation ids
