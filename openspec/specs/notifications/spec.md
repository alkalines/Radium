# Notifications

## Purpose

Inbox notifications with sealed content, Web Push delivery, and per-user
preferences. Content is sealed to the recipient before the row exists; the
push fallback is an outbox job, never a second send path.

## Requirements

### Requirement: Content is sealed before insert

Notification content SHALL be sealed to the recipient identity before the
insert (no pending/resume machinery). A failing notification rolls back only
its own savepoint (`notifyBestEffort`) and never the caller's transaction.

#### Scenario: Bad notification does not poison the turn

- **WHEN** sealing fails while notifying about a finished turn
- **THEN** the turn's results stand and no notification row exists

### Requirement: Push is claimed exactly once

The push fallback SHALL be a job enqueued with the row (10 s later) claiming
via a conditional `UPDATE` on `pushed_at`, so a retry never pushes twice.
Delivery failures (e.g. Web Push 410) surface as typed errors to the job,
which retries per outbox policy.

#### Scenario: Retried job does not double-push

- **WHEN** the push job runs twice for the same notification
- **THEN** exactly one Web Push request is sent

### Requirement: Producers are transactional at the source

Notifications SHALL be produced: at Chatroom turn end (after the reply is
saved), in ACP lifecycle/interaction transactions, by limit events (owner
only, never for archived workspaces — announced to Tabs by a job since it
runs inside callers' transactions), and from the open Tab claiming
`session_finished` when present.

#### Scenario: Limit event notifies only the owner

- **WHEN** a credential limit event fires in a workspace
- **THEN** the owner receives the notification and members do not

### Requirement: Preferences are per-user

Notification preferences SHALL live on `user_preferences` (following the
account, not the workspace) and gate channels per user.

#### Scenario: Preference silences push

- **WHEN** a user disables a push category and a matching notification fires
- **THEN** the inbox row exists but no push is attempted for that user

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
