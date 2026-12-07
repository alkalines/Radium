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
