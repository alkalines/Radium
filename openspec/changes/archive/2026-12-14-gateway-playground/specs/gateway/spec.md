# Gateway spec delta

## ADDED Requirements

### Requirement: Connector execution matches the Playground

Harness calls SHALL enforce current workspace access, operation-specific model routing and the same input bounds and settlement as the Playground.

#### Scenario: Wrong model type

- **WHEN** a Harness call names a chat model for embeddings
- **THEN** Gateway refuses the request without substituting another model or charging usage

### Requirement: Playground calls run owner-only through the shared services

The `gateway.playground` procedures SHALL require workspace ownership server-side, derive the workspace from the verified session (never client-supplied ids), and execute through the same decisions/extractions/embeddings services and bounds as the HTTP surfaces, via the normal Gateway capture and settlement workflow. Each committed call SHALL record exactly one usage row of its kind, and responses SHALL NOT contain credential values.

#### Scenario: Member cannot run a playground call

- **WHEN** a workspace member calls a playground procedure directly
- **THEN** the server refuses it, and no upstream is contacted and no usage row is written

#### Scenario: Playground decisions call settles and captures like the HTTP surface

- **WHEN** the owner runs a decisions question from the Playground against a fake upstream with workspace capture enabled
- **THEN** the typed answers return to the panel, exactly one `decisions`-kind usage row is recorded through normal settlement, and a telemetry request is captured under the workspace record flags with owner attribution

#### Scenario: Capture disabled means no capture record

- **WHEN** the owner runs a Playground call while workspace telemetry is disabled
- **THEN** no telemetry request is stored for it, while its usage row still records normally

#### Scenario: Playground extraction call settles like the HTTP surface

- **WHEN** the owner runs an extractions request from the Playground against a fake upstream
- **THEN** the typed answers return to the panel, exactly one `decisions`-kind usage row is recorded through normal settlement, and the extractions model list holds the same decisions-type models as decisions

#### Scenario: Rerun a saved generation

- **WHEN** the owner explicitly resends a saved request
- **THEN** the Gateway checks current access and routability and settles the new committed call once

### Requirement: Playground model choices are routable models of the right type

Each pane's model picker SHALL list only models the workspace can currently route for that operation, using the same routable-set definition as every other listing. A model that stops being routable SHALL disappear from the picker, and a call naming an unroutable or wrong-type model SHALL be refused explicitly instead of silently substituting another model.

#### Scenario: Tombstoned provider's model leaves the picker

- **WHEN** the owner tombstones the only provider offering the selected embedding model
- **THEN** that model is no longer offered in the Embeddings pane, and submitting the stale selection answers an explicit refusal rather than calling another provider

### Requirement: Cloud sessions are private to the current owner

Gateway SHALL save successful non-temporary Playground runs for the authenticated owner and workspace. Only that owner may read or delete them. Saving failures SHALL NOT cause another upstream call.

#### Scenario: Open on another device

- **WHEN** the same owner opens the workspace on another device
- **THEN** saved generations are available until deleted or evicted, and temporary generations are absent
