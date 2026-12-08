# Notifications — Delta

## ADDED Requirements

### Requirement: Worker load notifications are a producer of the notifications domain

The notifications domain SHALL carry a `worker_high_load` kind in a `workers` category (enabled, sound off by default) with fixed title text and a sealed body naming the Worker and the crossed resources. It SHALL be produced only via the best-effort notify port from the machine-metrics report (owner only, announced by job), resolve to the Workers settings path, and be accepted by the notifications schema.

#### Scenario: Owner sees a load notification in recent with a Workers path

- **WHEN** a worker-load notification exists for the signed-in owner
- **THEN** the owner's recent list shows the fixed load title under the workers category with the Workers settings path, and opening it switches to that notification's workspace

#### Scenario: Category off creates no row

- **WHEN** the owner disabled the workers category and a load notification is produced for them
- **THEN** no notification row is created and no push is attempted, exactly as for a disabled limits category

#### Scenario: Worker load has its own settings row and cue

- **WHEN** the owner opens Settings → Notifications
- **THEN** a Worker load row offers the same enable and sound switches as the other categories, and previewing its sound plays the workers cue
