# jobs

The Postgres transactional outbox: work enqueued from a mutation goes through `enqueue` inside the same Drizzle transaction, wakes runners over the bus, and drains with leases, attempts/backoff, and retention pruning (done 7d / dead 30d). The runner is an in-process worker started by server lifecycle.

## Start here

- **Entry:** `worker.ts` (`startJobWorker`, started in `http/lifecycle.ts`); `handlers.ts` registers every domain job module by side-effect import for the drain process.
- **Producer API:** `enqueue.ts` (`enqueue(tx, …)`, `wakeJobRunners`) — the only way domains should enqueue.
- **Registry/mechanics:** `registry.ts` (`defineJob`), `drain.ts`, `prune.ts`.

## Allowed upstream imports

- **Allowed (tier 0, platform):** `db`, `ports`. `handlers.ts` is a composition root and is exempt from the boundary rule: it registers the observability packages' job-handler factories (`notifications/jobs`, `telemetry/{gc,export}`) bound to the process ports/services and side-effect-imports the agent-runtime `usage/pricing` registrar so a draining process has every handler.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (jobs outbox).

## Tests

- **Primary:** `jobs.test.ts` (drain, enqueue, prune, registry, worker); the port adapter itself is covered in `../ports/jobs.test.ts`.

## Start here, not there

- Start in `enqueue.ts` for producer questions and `registry.ts` for "which job types exist"; do not start in `worker.ts` unless the task is drain/lifecycle behaviour.
- Do not enqueue outside the caller's transaction or add a parallel queue; if a handler seems missing, check `handlers.ts` registration first.
