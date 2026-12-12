# Proposal: Worker machine metrics

## Why

Neither Radium nor the owner can see what a Worker machine is actually doing: whether a local model will fit in VRAM, whether a machine is saturated, or whether a disk is filling up are all invisible today, because presence reports only a temp directory and a heartbeat. This change adds bounded, emit-only machine monitoring to the Worker — CPU, GPU, RAM, and disk — so the same snapshot can serve local-AI decisions, Worker health views, and future operational alerting without a per-feature probe.

## What Changes

- The Worker samples machine metrics locally on a configurable cadence and emits bounded snapshots (CPU aggregate and per-core utilization; per-GPU utilization, VRAM used/total, and temperature/power where the host exposes them; RAM totals; disk throughput and per-real-partition-mount space) through a machine-authenticated report procedure. Mounts backed by snap/loop images, bind mounts, overlays, or other non-partition sources are not collected, so the disk list stays the machine's real mounted partitions instead of every path the kernel reports.
- Monitoring is **emit-only**: the server never queries, configures, or acknowledges the sampling module, there is no metrics downlink notice, and a failed or rejected report is dropped without affecting tasks, ACP, or presence — the Worker only ever spits this information out.
- The server keeps the latest snapshot per Worker (with honest staleness when offline) and a bounded history of samples for the workspace owner, who is the only role that can read machine metrics; oversized, malformed, or too-frequent reports are refused at the contract boundary.
- An unavailable metric source (no NVIDIA/AMD tooling, a platform without disk counters) is reported as unavailable or absent for that source only — never fabricated, never zero-filled as if measured, and never fatal to the rest of the snapshot.
- The owner surface is a per-Worker dialog opened from the Worker's `…` menu on Settings → Workers (replacing the always-expanded inline panels): CPU, memory, per-GPU VRAM/utilization, and disk figures render as meter bars banded at 80% (elevated) and 90% (critical), with unavailable sections shown as unavailable and stale snapshots muted and labelled last-reported.
- When a stored snapshot shows a resource entering the critical band, the workspace owner receives a real notification (inbox, toast, and Web Push fallback through the existing notifications domain, under a switchable `workers` category that is on and silent by default); staying critical does not re-notify, and the elevated band alone never notifies.

## Out of Scope

- Configurable alert rules: thresholds are the fixed 80%/90% bands shared by the dialog and the notification producer; per-user threshold editing, sustained-duration rules, recovery notifications, and notification cooldown tuning are later refinements if the fixed bands prove noisy.
- Per-process metrics (process lists, command lines, per-command CPU/memory): the snapshot is machine-level aggregates only.
- Server-to-Worker control of sampling (remote interval changes, pause/resume commands): sampling configuration is local Worker configuration, deliberately outside the emit-only boundary.
- Engine-internal metrics (tokens/second, queue depth) — those belong to the `local-ai-engines` change's reported state, not to machine sampling.
- Long-term analytics, billing-style metering, or cross-workspace rollups.

## Capabilities

### New Capabilities

- `machine-metrics`: emit-only sampling and reporting of Worker machine CPU/GPU/RAM/disk metrics, their bounded snapshot shape (real-partition mounts only), server-side latest-plus-history storage with retention, owner-only reads, the meter-bar dialog surface with 80%/90% bands, and edge-triggered high-load notifications to the workspace owner.

### Modified Capabilities

- `worker-backend`: machine metrics ride the existing machine-authenticated Worker channel as a one-way report beside presence; no new downlink notice, no server-initiated metrics path, and revocation refuses reports on the next call like every machine call.
- `notifications`: a `worker_high_load` kind in a new `workers` preference category, produced by the agent-runtime metrics report from stored snapshots (owner only, sealed body, Workers-settings path), with the kind-check migration it requires.

## Impact

- Worker side: new collectors under `packages/worker/src/metrics/` (platform probes for CPU/memory/disk and per-vendor GPU tools/sysfs where present), sampled inside the existing Worker lifecycle without blocking tasks or ACP; contracts in `packages/contracts/src/worker/metrics.ts`.
- Server side: `packages/agent-runtime/src/workers/` gains the report procedure and owner read procedures; latest snapshots in Valkey, bounded sample history in a new agent-runtime schema fragment with an outbox retention job registered by the host (`packages/server/src/jobs/handlers.ts`), following the platform jobs pattern.
- Web: a per-Worker machine dialog opened from the Worker's `…` menu on the existing Workers surface, showing latest CPU/GPU/RAM/disk values as banded meter bars with observed-at staleness, owner-only, per the interface-design spec; the previous always-expanded inline panels and their text history lines are removed, edits to the notifications preferences surface for the new `workers` category included.
- Server/notifications: the metrics report procedure evaluates the accepted snapshot against the previously stored one and, on entering the critical band, notifies the workspace owner through the host-wired best-effort notify port (agent-runtime never imports the observability package); the new notification kind extends the notifications kind-check constraint via one generated migration.
- No new ports, topics, or inbound listeners; failure of every part of this change (collectors, reports, storage) must leave enrollment, presence, tasks, and ACP exactly as they are — verified by the existing suites staying green.
