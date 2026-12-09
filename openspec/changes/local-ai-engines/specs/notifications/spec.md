# Notifications

## ADDED Requirements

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
