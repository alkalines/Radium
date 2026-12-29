# Spec Delta

## ADDED Requirements

### Requirement: Memory follows workspace and Project authority

Membership removal SHALL immediately deny workspace-bound access and work, require new keys before affected shared writes and leave unrelated personal data intact. Archive suspends workspace use. Project deletion removes Project knowledge, not independent personal records. Workspace and account deletion purge owned private state and invalidate dependent work.

#### Scenario: Move or remove a member

- **WHEN** a private chat moves between Projects or its author loses membership
- **THEN** the move publishes nothing and invalidates old context; removal blocks subsequent reads, grants, processing and sync even before cleanup finishes

#### Scenario: Delete a Project

- **WHEN** a Project containing private and published knowledge is deleted
- **THEN** neither collection is available and pending indexing cannot recreate it; unrelated workspace notes remain
