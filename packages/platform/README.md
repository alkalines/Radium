# platform

The bottom of the server DAG: everything every domain depends on, extracted from
`packages/server` by the `extract-platform-package` change. Domains import it as
`platform/...`; it must never import `packages/server` or any domain package. Reactions that
used to be direct cross-domain calls are context ports wired by the host's composition root
(`packages/server/src/http/services.ts`) or outbox jobs handled by their owning domain.

## Exports

- `./ports` — Postgres/Valkey/bus/blob ports and Bun/Node adapters (`ports/index.ts` selects
  the runtime adapter; `ports/bun`, `ports/node` are the adapters).
- `./env` — the server environment schema and `readEnv` (the host's `src/env.ts` re-exports it).
- `./db/schema` — every Drizzle schema fragment (one migration history; the host's
  `src/db/schema/index.ts` aggregates by re-exporting this). Domain extractions move their
  fragment into their own package.
- `./live`, `./jobs`, `./secrets`, `./auth`, `./trpc`, `./workspaces` — barrels over the
  matching `src/` folders; deep imports (`platform/live/invalidations`,
  `platform/jobs/enqueue`, `platform/workspaces/access`, …) are the norm in server code.
- `./e2ee-policy` — identity/workspace-key policy (`src/e2ee/policy.ts`); chat keys and
  worker keys stay with their domains.
- `./testkit` — shared real-Postgres/Valkey fixtures (`testEnv`, `uniqueKey`,
  `migrateTestDatabase`, `serveForTests`). Host-composition test helpers (authenticated
  caller, domain fixtures) stay in `packages/server/src/test/`.

Every `src/<domain>/` folder has its own `README.md` map, carried over from the server.

## Boundaries

- Factories over injected deps (`createTrpc`, `createSessionProcedure`, `createContext` over
  `ContextDependencies`); the host's `createServices` remains the one composition root. No
  module here reads `process.env` except `env.ts`'s reader and adapter selection in
  `ports/index.ts`, and none imports host/domain code.
- Auth takes its OPAQUE payload hooks and personal-workspace provisioner as injected
  dependencies (`createAuth`); the host wires the E2EE hooks and the workspaces insert.
- Workspace settings routability, chat-read checks, roster-worker admission and worker trust
  notices are context ports (`routableModels`, `canReadChat`, `admitRosterWorkers`,
  `notifyWorkspaceWorkers`), each `null` when the host wires no gateway/chatroom/workers
  domain, failing closed where the answer would grant access.
- Member removal enqueues `workspace.member-removed` in the removal transaction
  (schema registered producer-side via `defineJobType`); the chatroom domain handles it.
  The key-epoch rotation stays in the removal transaction — it must commit atomically with
  losing membership.

## Checks

`bun run --cwd packages/platform typecheck` and `bun run --cwd packages/platform test`
(real Postgres/Valkey, like the server suites).
