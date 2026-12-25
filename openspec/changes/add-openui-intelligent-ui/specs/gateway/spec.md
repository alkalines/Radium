# Gateway spec delta

## ADDED Requirements

### Requirement: Filtered frames do not stall completion

Gateway SHALL continue a streaming reply across filtered or buffered frames until the next visible frame, completion, cancellation or error. Normal completion SHALL settle usage and close the stream even when the final upstream marker is filtered.

#### Scenario: Chatroom receives a complete reply

- **WHEN** an upstream finishes a plain text or tool reply with a marker consumed by the adapter
- **THEN** Chatroom receives the end of the step and can save the reply or continue after the tool
