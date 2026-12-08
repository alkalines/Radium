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

Each snapshot SHALL carry, as available: CPU aggregate and per-core utilization, RAM total and used/available, disk read/write throughput and per-real-partition-mount free/total space, and per-GPU utilization and VRAM used/total (plus temperature/power where the host exposes them) for one or many devices. Every list SHALL be bounded in size, and truncation beyond the bound SHALL be flagged rather than silently dropping entries.

#### Scenario: Multi-GPU machine

- **WHEN** a Worker host has two GPUs with different VRAM pressure
- **THEN** the snapshot lists both devices separately with their own utilization and VRAM figures

#### Scenario: Iowait-accounted idle time is idle, not load

- **WHEN** a Linux core's idle interval is accounted in `/proc/stat`'s iowait field while it runs no work (deep-idle accounting)
- **THEN** that core reports near-zero utilization, agreeing with `/proc/stat` readers such as btop, instead of a phantom 100%, and the aggregate stays consistent with the per-core figures

#### Scenario: AMD device is named by its model, not its PCI id

- **WHEN** an AMD GPU's sysfs exposes only hex PCI vendor/device ids and `rocm-smi` on the host reports the marketing name
- **THEN** the snapshot's device carries that model name and the vendor `AMD`, and no hex id is presented as the device's identity

#### Scenario: Many-core machine stays bounded

- **WHEN** a host has more cores than the report bound allows
- **THEN** the snapshot flags truncation instead of growing without limit or failing the whole report

### Requirement: Disk space is reported per real mounted partition only

Disk mounts in a snapshot SHALL be mounts backed by a real block-device partition or device-mapper volume, one entry per source device. Non-partition mounts (snap/loop, overlay, FUSE, network, pseudo-filesystems) SHALL NOT appear, and an unreadable mount list SHALL fall back to the root mount alone.

#### Scenario: Snap and overlay mounts do not crowd out real disks

- **WHEN** a host's mount list contains snap loop mounts, a container overlay mount, and two partition mounts
- **THEN** the snapshot's mounts contain only the two partition mounts, each with its own free/total space

#### Scenario: One filesystem mounted twice reports once

- **WHEN** the same partition is bind-mounted at a second path (or several btrfs subvolumes share one device)
- **THEN** the snapshot carries a single entry for that device, at its first mounted path

#### Scenario: No readable mount list falls back to root

- **WHEN** the Worker's platform cannot list mounts
- **THEN** the snapshot reports the root mount's space only, and throughput/sections that can be measured still appear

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

### Requirement: The owner surface is a per-Worker dialog with banded meter bars

Machine metrics SHALL be presented in a dialog opened from the Worker's row menu on the Workers settings surface, not in always-expanded inline panels. Each measured figure SHALL render as a meter bar banded at 80% (elevated) and 90% (critical) with its values beside it. Stale snapshots SHALL be labelled last-reported and not styled as live; unavailable figures SHALL read as unavailable, never as a zero bar.

#### Scenario: Owner opens metrics from the Worker row

- **WHEN** the workspace owner chooses Machine metrics in a Worker's `…` menu
- **THEN** a dialog for that Worker opens showing its latest snapshot's CPU, memory, GPU, and disk meters, and no other Worker's panel expands on the page

#### Scenario: Open dialog follows incoming snapshots without reopening

- **WHEN** a Worker reports a new snapshot while its metrics dialog is open
- **THEN** the dialog's meters and last-reported label update within about a second, including ticking over to stale if reports stop

#### Scenario: Per-core load is readable as labeled per-core tracking

- **WHEN** the snapshot carries per-core utilization and a few cores are pegged while the aggregate is low
- **THEN** the dialog shows one labeled column per core (fill height = that core's current utilization, index below, exact percent on hover) with a peak-core readout, and idle cores show empty tracks rather than placeholder marks

#### Scenario: Elevated and critical bands are visible at a glance

- **WHEN** the latest snapshot shows memory at 85% used and VRAM at 96% used
- **THEN** the memory meter is styled elevated and the VRAM meter critical, each with its percentage readable as text, while figures below 80% keep the neutral styling

#### Scenario: Stale snapshot does not look live

- **WHEN** a Worker has been offline past the staleness bound and the owner opens its metrics
- **THEN** the dialog labels the values last-reported with their observed-at time and styles the bars as stale rather than current

#### Scenario: Unavailable GPU is not a zero bar

- **WHEN** the host exposes no GPU tooling
- **THEN** the dialog's graphics section reads unavailable and shows no GPU meter at 0%

### Requirement: Entering the critical band notifies the workspace owner

When a resource enters the 90% critical band against the previously stored snapshot, the server SHALL create one owner notification naming the Worker and every crossed resource, under the `workers` category. Staying critical SHALL NOT re-notify, the elevated band alone SHALL NOT notify, members SHALL NOT receive these, and a delivery failure SHALL NOT refuse the report.

#### Scenario: Crossing into critical notifies the owner once

- **WHEN** a Worker's snapshot crosses from 70% to 96% CPU and no other resource crosses
- **THEN** the workspace owner receives one worker-load notification naming that Worker and its CPU, sealed content included, and members receive nothing

#### Scenario: Staying critical stays silent

- **WHEN** the following snapshots keep CPU at or above 90%
- **THEN** no further load notification arrives until CPU has been observed below 90% and crosses again

#### Scenario: Elevated alone never notifies

- **WHEN** a snapshot shows memory at 85% after a normal reading
- **THEN** no notification is created, while the owner's dialog still styles the memory meter elevated

#### Scenario: Owner preference silences load notifications

- **WHEN** the owner has switched the workers notification category off and a resource crosses into critical
- **THEN** no inbox row or push is created for that crossing, and the snapshot is still stored and readable
