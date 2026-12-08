## 1. Worker collectors (`packages/worker/src/metrics/`)

- [x] 1.1 Add the sampler that assembles one bounded snapshot per tick under a per-tick deadline: collectors that overrun are skipped for that tick (never queued), a failing collector marks only its section unavailable, and sampling never runs on the task/ACP consumption path
- [x] 1.2 Implement CPU (aggregate + per-core deltas, honest first-tick behavior), RAM (total/used/available), and disk (counter-delta throughput, per-mount space with bounded mount list and truncation flag) collectors with fixture-based tests per platform source
- [x] 1.3 Implement GPU collection by probing existing host tooling only (`nvidia-smi`, `rocm-smi`/amdgpu sysfs; nothing installed), per-device utilization/VRAM and temperature/power where exposed, unavailable markers elsewhere, tested with recorded tool-output fixtures
- [x] 1.4 Wire sampling into the Worker lifecycle on a local configurable cadence (default aligned with the 20 s presence heartbeat, documented floor), starting/stopping with the control connection and `forget`, with report failure dropped silently and never fatal to presence, tasks, or ACP

## 2. Contracts and server storage (`packages/contracts`, `packages/agent-runtime/src/workers/`)

- [x] 2.1 Define `contracts/worker/metrics.ts`: bounded snapshot schema (list caps, numeric ranges, observed-at, per-section availability, truncation flags) plus the cadence/payload constants shared with the Worker
- [x] 2.2 Add the `workerProcedure` report endpoint storing the latest snapshot in Valkey with TTL, refusing oversized/malformed/too-frequent reports and any report from a revoked Worker; no downlink notice is added
- [x] 2.3 Add the schema fragment for bounded sample history, re-export it from the server schema index, generate the migration, and wire retention pruning by age/count per worker into the existing `workers:prune` scheduled task (domain prune function; deviation from the outbox-job wording recorded in design.md)
- [x] 2.4 Add owner-only read procedures (latest snapshot with staleness, bounded history range) in the workers domain; members are refused and no metric value flows into presence, telemetry capture, or chat

## 3. Owner surface (web)

- [x] 3.1 Add the per-Worker machine panel to the existing Workers surface per the interface-design spec: CPU, per-GPU VRAM/utilization, RAM, and disk figures with observed-at staleness and a short history, unavailable sections shown as unavailable (never zero), owner-only routing

## 4. Verification

- [x] 4.1 Run Worker unit suites for collectors/sampler (fixture counters and tool output, deadline skip, truncation, unavailable-source cases) and focused server tests (contract bounds, rate refusal, owner-only reads, retention prune) against the test database
- [x] 4.2 Prove preserved behavior: existing presence/tasks/ACP/Gateway suites stay green, and a stalled-collector test shows task execution/receipts unaffected
- [x] 4.3 Run `bun run typecheck`, targeted lint/format on touched paths, and `openspec validate --all --strict`; document cadence configuration, retention bounds, and the emit-only guarantee in the Worker README and `docs/deployment.md`, noting which vendor outputs are fixture-tested only versus hardware-checked

## 5. Revision: real-partition mounts (Worker collector)

- [x] 5.1 Restrict the disk collector's mount list to real partition/device-mapper mounts, deduped by source device (snap/loop/overlay/FUSE/network mounts excluded, root fallback unchanged), with fixture tests for the excluded sources, bind duplicates, and mapper volumes
- [x] 5.2 Add the shared 80%/90% band constants, `machineMetricBand`, and the pure previous-vs-current `machineMetricAlerts` evaluator to `contracts/worker/metrics.ts`, with unit coverage through the server metrics suite (crossing, staying critical, elevated-only)

## 6. Revision: high-load notifications and dialog surface (server, contracts, web)

- [x] 6.1 Add the `worker_high_load` notification kind and `workers` category to `contracts/notifications/contract.ts` (defaults enabled/sound-off, title, bounded body builder, Workers-settings path), extend the web preferences panel and sound cue for the category, and generate the migration widening the notifications kind check
- [x] 6.2 Produce owner load notifications from the metrics report procedure via `ctx.notifyBestEffort` (`announceByJob`, best-effort so reports never fail for an alert), edge-triggered on entering the critical band; server tests against the test database prove crossing notifies only the owner once per episode, elevated alone is silent, and a disabled category creates no row
- [x] 6.3 Replace the inline per-Worker metrics panels with a "Machine metrics" dialog opened from each Worker's `…` menu: banded meter bars (primary/awaiting/destructive by band, idle when stale) for CPU (with per-core strip), memory, per-GPU utilization/VRAM, and per-mount disk, unavailable sections as prose, mount dedupe/cap for pre-revision snapshots; unit-test the new format helpers
- [x] 6.4 Verify: Worker collector/unit suites, focused server metrics + notifications suites against the test database, web format tests and `vite:build`, typechecks, targeted lint/format, `openspec validate --all --strict`; update the Worker README and `docs/deployment.md` machine-metrics sections (real-partition mounts, dialog location, bands, owner notifications)

## 7. Revision follow-up: live dialog cadence, meter rendering, GPU naming

- [x] 7.1 Poll the dialog's latest snapshot every second while open (with a one-second local clock for the last-reported label) instead of every 15 seconds
- [x] 7.2 Render meter tracks tinted in their band color and put the per-core strip on a visible track, so unfilled remainders and inter-core gaps no longer read as white stripes on the dialog background
- [x] 7.3 Name AMD GPUs from a cached `rocm-smi --showproductname` lookup matched by PCI device id (sysfs `product_name` still wins where present), store vendor `AMD` instead of the `0x1002` hex id, and title devices `GPU {index}: {model}` in the dialog and alert labels (hex vendors from older Workers never display); fixture tests for the parser, the cached collector lookup, and the title formats

## 8. Revision follow-up: readable per-core tracking in the dialog

- [x] 8.1 Replace the unlabeled per-core strip (minimum-height dashes + floating blocks) with labeled per-core columns: fill height = current per-core utilization, core index below each column, exact percent on hover, peak-core readout, idle cores as empty tracks, heights animating between live snapshots

## 9. Revision follow-up: CPU collector reads /proc/stat on Linux

- [x] 9.1 Parse `/proc/stat` per-core lines in the CPU collector on Linux (idle + iowait as idle, system + softirq + steal as sys; `os.cpus()` fallback off Linux or when unreadable), since libuv drops iowait and reported phantom 100% deep-idle cores; regression tests for the field mapping and the iowait-interval case, verified live against `/proc/stat` under pinned load
