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

### Requirement: Local-AI operation outcomes notify the queuing owner

The notifications domain SHALL carry `local_ai_operation_finished`/`local_ai_operation_failed` in the `workers` category (sound off by default) with fixed titles and a sealed body naming verb, Worker, backend hint, and fixed code — never a model name the sealed command hides. Produced via the best-effort port at exactly-once terminal receipt for the queuing owner, resolving to Local AI settings. Quiet kinds SHALL NOT notify; repeated receipts SHALL NOT re-notify.

#### Scenario: A pull that finishes while the owner is elsewhere notifies

- **WHEN** a queued pull succeeds on a Worker and the owner is looking at another screen (or no screen)
- **THEN** the owner receives a finished notification under the workers category naming the pull and the Worker, delivered as the top-right card in an open Tab or by the push fallback, and opening it lands on Local AI settings in that notification's workspace

#### Scenario: A failed load names its fixed code

- **WHEN** a queued load fails on a Worker with a fixed error code
- **THEN** the owner receives a failed notification whose sealed body names the load, the Worker, and the fixed code, with the readable explanation and any engine output staying on the Local AI panel it opens

#### Scenario: A repeated receipt does not notify twice

- **WHEN** the Worker receipts the same terminal command status twice, or receipts a status that conflicts with the stored terminal one
- **THEN** exactly one outcome notification exists for that command

#### Scenario: Quiet commands stay silent

- **WHEN** a resolve, preflight, retune, configure, or sudo-credential command finishes on a Worker
- **THEN** no local-AI operation notification is created for it, whatever its outcome

#### Scenario: Workers category off creates no row

- **WHEN** the owner disabled the workers category and a local-AI operation finishes for them
- **THEN** no notification row is created and no push is attempted, exactly as for a disabled Worker-load category
