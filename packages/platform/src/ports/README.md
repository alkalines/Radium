# ports

Runtime ports hiding Bun vs Node behind one contract: Postgres (`db`), Valkey KV/bus/scripts, blob storage, and the job-runner port. Every domain receives its dependencies through `Ports`; no domain constructs runtime adapters itself.

## Start here

- **Entry:** `index.ts` (`getPorts`) and `types.ts` (`Ports`, `Database` — the types most server files import).
- **Adapters:** `bun.ts`, `node.ts`, `edge.ts` (selection in `index.ts` via `RADIUM_PORTS`: Bun native, Node TCP, or edge HTTP — postgres-js over a pooled/Hyperdrive endpoint, Redis REST, `s3` blobs only), `kv.ts`, `bus.ts`, `blobs.ts`, `jobs.ts` (`startJobRunner`).

## Allowed upstream imports

- **Allowed (tier 0, platform):** only the root `env.ts`. Nothing imports `ports` upward — it is the lowest layer, and every other domain may import it.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (runtime ports).

## Tests

- **Primary:** `ports.test.ts` (all three adapters; edge over the testkit's fake REST Redis); **also:** `edge.test.ts` (REST client units), `blobs.test.ts`, `jobs.test.ts`.

## Start here, not there

- Start in `types.ts` for the contract and `index.ts` for wiring; do not start in `bun.ts`/`node.ts` unless the task is runtime-specific.
- Do not add a new runtime capability outside this folder; add the port to `types.ts` and both adapters here.
