# Gateway spec delta

## ADDED Requirements

### Requirement: Playground calls run owner-only through the shared services

The `gateway.playground` procedures SHALL require workspace ownership server-side, SHALL derive the workspace from the verified session and never from client-supplied ids, and SHALL execute through the same decisions/embeddings services and validation bounds as the HTTP surfaces. Each committed call SHALL record exactly one usage row of its kind, playground payloads SHALL NOT be sent to telemetry capture under any setting, and responses SHALL NOT contain credential values.

#### Scenario: Member cannot run a playground call

- **WHEN** a workspace member calls a playground procedure directly
- **THEN** the server refuses it, and no upstream is contacted and no usage row is written

#### Scenario: Playground decisions call settles like the HTTP surface

- **WHEN** the owner runs a decisions question from the Playground against a fake upstream
- **THEN** the typed answers return to the panel, exactly one `decisions`-kind usage row is recorded, and no capture row is created even when workspace capture is enabled

### Requirement: Playground model choices are routable models of the right type

Each pane's model picker SHALL list only models the workspace can currently route for that operation, using the same routable-set definition as every other listing. A model that stops being routable SHALL disappear from the picker, and a call naming an unroutable or wrong-type model SHALL be refused explicitly instead of silently substituting another model.

#### Scenario: Tombstoned provider's model leaves the picker

- **WHEN** the owner tombstones the only provider offering the selected embedding model
- **THEN** that model is no longer offered in the Embeddings pane, and submitting the stale selection answers an explicit refusal rather than calling another provider
