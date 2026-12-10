# Local AI — Delta

## ADDED Requirements

### Requirement: Owners can force an on-demand Worker re-scan

An owner SHALL be able to queue a signed `refresh` command for a certified Worker. On claiming it, the Worker SHALL re-detect engines, re-list models and hardware, send a fresh bounded report, and receipt `done` — without mutating any engine. Verification matches every other command: an unsigned, forged, non-owner, stale, or replayed refresh is refused with its fixed code and triggers no scan. Queued while offline, it runs on reconnect.

#### Scenario: Refresh advances the reported state now

- **WHEN** the owner queues a refresh for a connected Worker whose last report is minutes old (for example after installing an engine outside Radium)
- **THEN** the Worker claims it, re-scans, and its next stored report carries a current `observedAt` with the fresh engines and models, and the command receipts `done` without any engine mutation

#### Scenario: Forged refresh takes no action

- **WHEN** a refresh claim does not verify as an owner-signed, fresh, unreplayed command
- **THEN** the Worker receipts it failed with the fixed refusal code and runs no scan for it

#### Scenario: Refresh queued while offline runs on reconnect

- **WHEN** the owner queues a refresh and the Worker is offline, then the Worker reconnects
- **THEN** the queued refresh is claimed on the reconnect `sync`, a fresh report follows, and the command receipts `done`
