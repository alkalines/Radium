# Machine Metrics — Delta

## Purpose

Emit-only Worker machine monitoring: what is sampled, in what bounded shape, how the server stores it, and who may read it.

## ADDED Requirements

### Requirement: Monitoring is emit-only

The Worker SHALL sample machine metrics locally and emit snapshots to the server; the server SHALL NOT query, configure, pause, or acknowledge the sampling module, and no server message SHALL be required for sampling to continue. The only controls are local Worker configuration and the Worker's own lifecycle (stop, forget, revocation).

#### Scenario: Server never asks

- **WHEN** the server has sent nothing metric-related since the Worker started
- **THEN** snapshots still arrive on the local cadence, and no downlink notice exists for metrics

#### Scenario: Rejected report does not disturb the Worker

- **WHEN** the server refuses a snapshot as malformed or too frequent
- **THEN** the Worker drops it, keeps sampling locally, and tasks/ACP/presence continue unaffected

### Requirement: The snapshot covers CPU, GPU, RAM, and disk in bounded form

Each snapshot SHALL carry, as available: CPU aggregate and per-core utilization, RAM total and used/available, disk read/write throughput and per-mount free/total space, and per-GPU utilization and VRAM used/total (plus temperature/power where the host exposes them) for one or many devices. Every list SHALL be bounded in size, and truncation beyond the bound SHALL be flagged rather than silently dropping entries.

#### Scenario: Multi-GPU machine

- **WHEN** a Worker host has two GPUs with different VRAM pressure
- **THEN** the snapshot lists both devices separately with their own utilization and VRAM figures

#### Scenario: Many-core machine stays bounded

- **WHEN** a host has more cores than the report bound allows
- **THEN** the snapshot flags truncation instead of growing without limit or failing the whole report

### Requirement: Unavailable sources are absent, never fabricated

A metric whose source is missing on the host (no GPU tooling, a platform without disk counters, permission denied) SHALL be reported as unavailable or omitted for that source only. The Worker MUST NOT invent values, substitute zeros as if measured, or let one failing collector fail the whole snapshot.

#### Scenario: No GPU on the machine

- **WHEN** a Worker runs on a headless host with no GPU
- **THEN** the snapshot reports CPU/RAM/disk normally and the GPU section as unavailable, with no zeroed GPU presented as measured

#### Scenario: One collector fails

- **WHEN** the disk-throughput collector errors on a given tick
- **THEN** that tick's snapshot still carries the other sections and sampling continues next tick

### Requirement: Snapshots are machine aggregates only

Snapshots SHALL contain machine-level aggregates and device figures only — never process lists or command lines, file names beyond mount points, environment values, prompts, completions, or credentials. Disk space is reported per mount point; per-file and per-process detail MUST NOT be collected for this feature.

#### Scenario: No process detail in a snapshot

- **WHEN** the owner reads a Worker's latest snapshot
- **THEN** it shows machine and device aggregates and no list of running processes or their command lines exists to show

### Requirement: Latest snapshot and bounded history are stored honestly

The server SHALL keep the latest accepted snapshot per Worker with its observed-at time and SHALL present a disconnected Worker's snapshot as last-reported, never as current. Sample history SHALL be retained under a fixed bound (count and age) enforced by a background job, and storage growth from metrics SHALL NOT be unbounded.

#### Scenario: Offline Worker's metrics go stale visibly

- **WHEN** a Worker disconnects after its last snapshot
- **THEN** the owner's view shows that snapshot marked with its observed-at time, not as live values

#### Scenario: Old samples are pruned

- **WHEN** sample history for a Worker passes the retention bound and the retention job runs
- **THEN** the oldest samples are deleted and the newest retained samples remain readable

### Requirement: Reads are workspace-owner only

Machine metrics SHALL be readable only by the workspace owner, through owner procedures over the machine-authenticated report path's stored state. Members SHALL NOT receive CPU/GPU/RAM/disk figures for a Worker's machine, and no metric value SHALL flow into chat content, telemetry capture, or member-visible presence.

#### Scenario: Member cannot read machine metrics

- **WHEN** a workspace member requests a Worker's machine metrics
- **THEN** the request is refused and no figures are returned

### Requirement: Reports are bounded and rate-limited at the contract boundary

The server SHALL accept snapshots only through the shared contract schema (bounded payload size, bounded list lengths, numeric ranges) authenticated as the reporting Worker, and SHALL refuse oversized, malformed, or implausibly frequent reports without storing them. Revocation SHALL refuse the next report exactly as it refuses every other machine call.

#### Scenario: Oversized snapshot refused

- **WHEN** a Worker submits a snapshot larger than the contract bound, lists swollen beyond their caps
- **THEN** nothing is stored and the previously stored latest snapshot remains the readable one

#### Scenario: Revoked Worker stops reporting

- **WHEN** a Worker is revoked and submits its next scheduled snapshot
- **THEN** the report is refused and no new snapshot is stored for it
