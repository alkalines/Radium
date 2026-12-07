# Design

## Context

Presence already proves the shape: the Worker heartbeats every 20 s (`WORKER_HEARTBEAT_INTERVAL_MS`), the report is advisory-only and failure-tolerant, and the server treats it as display state that never authorizes anything. Metrics deliberately mirror that path — same machine-authenticated channel, same drop-on-failure semantics — with two deliberate differences: metrics are measurements with retention (so they need bounded durable history, not just a Valkey key), and the emit-only rule is stricter than presence (presence is re-read on `sync`; metrics are never requested by anyone, on any notice, ever).

## Collection (`packages/worker/src/metrics/`)

- Collectors are small, independent, per-source modules behind one sampler that assembles the contract snapshot; each collector returns values or an unavailable marker and can never throw past its own boundary. A per-tick deadline (design choice: a few seconds, via abort/timeout around subprocess probes) abandons slow collectors for that tick.
- **CPU**: utilization from deltas between ticks (aggregate plus per-core), using OS counters (`os.cpus()` times on Node/Bun) and, on Linux, `/proc/stat` where core counts or steal time matter; the first tick after start reports aggregate-only or unavailable per-core rather than a fabricated rate from a zero baseline.
- **RAM**: total/used/available from OS totals refined by `/proc/meminfo` (`MemAvailable`) on Linux, so "used" does not silently include reclaimable cache.
- **Disk**: throughput from cumulative counter deltas (`/proc/diskstats` on Linux; platform counters or aggregate-only fallback elsewhere) and space per mount from `statfs`, capped to a bounded mount list (design choice: skip pseudo/rootless mounts, cap count, flag truncation in the snapshot).
- **GPU**: probe what the host already has, install nothing — `nvidia-smi` query mode for NVIDIA, `rocm-smi`/amdgpu sysfs for AMD, and an explicit unavailable marker when neither exists. Device identity is index + vendor/model string as reported by the tool; per-device utilization, VRAM used/total, and temperature/power are included only where the tool reports them.
- Cadence is local Worker configuration (design default: align with the 20 s presence heartbeat; configurable within a documented floor so a misconfiguration cannot flood the server — the server-side rate bound below is the real guardrail). Sampling starts only while the Worker is connected and stops with the control connection, `forget`, or shutdown; there is deliberately no remote knob.

## Contract and transport

- `packages/contracts/src/worker/metrics.ts` defines the snapshot schema (bounded lists: cores, GPUs, mounts; numeric ranges; observed-at timestamp; per-section availability markers instead of nullable soup) following the style of `presence.ts`/`chat-tools.ts`. The bound is a payload budget (design choice: tens of KiB) enforced by the schema, not by goodwill.
- Transport is one new `workerProcedure` mutation in the agent-runtime workers router (e.g. `worker.reportMachineMetrics`), authenticated exactly like `reportPresence`; revocation therefore refuses the next report with no new machinery. No downlink notice is added to `WorkerNotice`, and the Worker never waits for a metrics-specific response beyond the call's own success/failure to log-and-drop.

## Storage and retention

- Latest snapshot per Worker goes to Valkey (`machine-metrics:{workerId}`, TTL a small multiple of the expected cadence) so owner reads are cheap and offline workers naturally go stale. History goes to a new agent-runtime schema fragment (`worker_metric_samples`: worker/workspace ids, observed-at, bounded snapshot jsonb) re-exported by the server schema index with one generated migration.
- Retention is a domain prune function (`pruneMachineMetrics`, age/count bounds as constants) called from the existing `workers:prune` Nitro scheduled task, like every other Worker prune; this replaces the originally planned outbox job, which would have needed a scheduled enqueuer anyway for a pure periodic prune with no event payload. The latest read falls back to the newest history row when the Valkey cache has expired, so an offline Worker's last snapshot stays visible as stale instead of vanishing at TTL. The keep-it-simple bound (7 days or 10,000 samples per worker, whichever prunes first) is stated in the prune function and the deployment docs, not hidden.
- Reads are `ownedWorkspaceProcedure`s in `packages/agent-runtime/src/workers/`: latest-snapshot and history-range reads for the workspace owner only. Metric rows are workspace-scoped like every domain row; archival/revocation follows the owning domain's existing rules rather than new ones.

## Consumers and preservation

- First consumers are the Workers settings surface (per-machine CPU/GPU/RAM/disk panel with staleness) and, later, local-AI decisions in the sibling change (VRAM headroom before a pull) reading the same stored snapshot server-side. Alerting is explicitly not built here; if a future change wires thresholds to notifications, it consumes this stored state through the observability seams rather than adding a second sampler.
- Existing behavior preserved and guarded by existing suites: enrollment/re-enrollment, presence online-window semantics, sealed tasks and receipts, ACP host/frames, Gateway. New coverage: collector unit tests with fixture counter/tool outputs (including truncated multi-core/multi-GPU fixtures), sampler deadline/skip tests, contract bound tests, server tests for rate/size refusal, owner-only reads, staleness presentation, and retention pruning against the test database.

## Risks

- **Vendor tooling variance**: `nvidia-smi`/`rocm-smi` output and permissions vary wildly; parsers must degrade to unavailable per device, and every fixture we cannot reproduce on real hardware is landed as a unit fixture only, called out as such — never presented as hardware-verified.
- **Sampling overhead on weak machines**: subprocess probes (especially GPU tools) can cost hundreds of milliseconds; the tick deadline, subprocess-free fast paths (sysfs/counters first), and skip-don't-queue rule keep the cost bounded, and the local cadence floor prevents self-inflicted load.
- **Privacy creep**: machine metrics look harmless but answer "is anyone home and how hard is the machine working"; owner-only reads, machine-aggregate-only shape, and the no-process-detail rule are the spec-level guardrails, and future consumers must re-justify wider visibility in their own change.
- **Storage growth**: at 20 s cadence a snapshot is ~4,300 rows/day/worker; the retention bound and payload caps are therefore requirements, not tuning details, and history reads must stay range-bounded in the contract.
