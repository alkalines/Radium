# Spec Delta

## ADDED Requirements

### Requirement: Memory Library shows knowledge and control

Home SHALL open a searchable Memory Library with scope, topic and type filters, profile and environment views, sources, historical values, activity, edit, pin, restore, audience preview, portability and confirmed deletion or reset. Distinguish local, syncing, synchronized, conflict and failed states.

#### Scenario: Local save is not durable sync

- **WHEN** an offline edit remains queued or local storage fails
- **THEN** the Library distinguishes the unsynchronized copy and possible loss from a failed local save and offers retry or conflict resolution

### Requirement: Sessions explain disclosure

The composer SHALL expose the active mode and destination before sending. Each reply SHALL let authorized readers inspect what was supplied, its origin, selection reason, token cost and destination without claiming causal influence. Explain that existing replies and already transmitted information cannot be recalled.

#### Scenario: Inspect a reply after revocation

- **WHEN** an earlier source is no longer accessible
- **THEN** its details are withheld rather than reconstructed from the trace

### Requirement: Processing settings show consequences

Settings SHALL distinguish chat, generation for memory and embedding choices, local and external consent, processing limits, coverage, progress, pause, cancel and resume. Model changes explain pending work, incompatible rebuilds and optional cancellation.

#### Scenario: Replace a model during interruption

- **WHEN** a user changes models with ongoing work and partial indexing
- **THEN** they see which attempts may finish, which require rebuilding, what search remains available and whether progress awaits a device, a model or review

### Requirement: Custom skills share the Skills manager

Skills SHALL provide search and installed, custom and archived filters, origin, scope, file count, activation and pin status. Users can create, duplicate, import, export, edit metadata, add, rename and remove files and permitted directories, preview resources, compare revisions and restore an earlier version. Distinguish a saved draft from the active package and show pin overflow.

#### Scenario: Edit one reference without activating an incomplete package

- **WHEN** a user renames a reference, previews a template and loses connectivity during save
- **THEN** the editor shows pending changes and the last complete active version remains identifiable and usable

#### Scenario: Destructive actions are distinct

- **WHEN** a user chooses permanent deletion rather than disable or archive
- **THEN** confirmation identifies the affected package and revisions, separate published copies and the limits of removing previously delivered content
