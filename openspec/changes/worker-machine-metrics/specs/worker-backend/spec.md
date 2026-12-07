# Worker Backend — Delta

## ADDED Requirements

### Requirement: Machine-metric reports are one-way beside presence

Workers SHALL emit machine-metric snapshots through a machine-authenticated (`ctx.worker`) report procedure alongside the existing advisory presence heartbeat, independent of it: metrics reports SHALL NOT carry the temp-directory/presence payload, presence SHALL NOT carry metrics, and failure of either SHALL NOT fail the other. No downlink notice SHALL exist for metrics; the server stores what arrives and asks for nothing.

#### Scenario: Metrics failure leaves presence intact

- **WHEN** every metrics collector on a Worker errors for several ticks
- **THEN** presence heartbeats continue, the Worker still counts as online in its window, and no snapshot section claims values that were never measured

#### Scenario: Presence failure leaves sampling intact

- **WHEN** presence reports fail while the connection is otherwise up
- **THEN** local sampling and metric emission continue on their own cadence and recover independently

### Requirement: Sampling never blocks execution consumers

Metric sampling SHALL run off the Worker's task/ACP consumption path with bounded per-tick work, so a slow or hung collector (for example a vendor GPU tool that stalls) cannot delay task claims, Bash execution, edit operations, or ACP frame relay beyond the tick being skipped. A tick that overruns its budget SHALL be skipped, not queued up.

#### Scenario: Stalled GPU probe does not stall tasks

- **WHEN** a GPU probe hangs past its tick budget while a Bash task is claimed
- **THEN** the task still executes and receipts normally, and the hung tick is abandoned rather than replayed
