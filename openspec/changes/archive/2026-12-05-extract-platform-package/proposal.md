# Extract the platform package

## Why

First physical extraction: everything every domain depends on — ports
(db/kv/bus/blobs), live log + invalidations, jobs outbox, secrets, rate
limit, logging, files store, auth wiring, tRPC core (init/context/procedure
factories), workspaces/projects/preferences, and E2EE identity/workspace-key
policy — becomes `packages/platform`, so domain packages can depend downward
only. Pure refactor: no behavior change.

## What Changes

- `packages/platform` exports ports + adapters (Bun/Node), live log/follow/subscription helpers, jobs enqueue/runner, SecretStore, rate-limit Lua, logging, blob store, auth creation, tRPC init/context/procedures, workspace access/policy, projects, preferences
- Host (`packages/server`) keeps only: Nitro/Hono entry, services composition, router assembly, schema aggregation + migrations, scheduled tasks, env
- Break known cycles: auth sign-up hooks take injected callbacks (personal-workspace creation, OPAQUE hooks move behind ports); default-model catalogue validation moves to gateway's settings writer; member-removal reactions become outbox jobs handled by their domains
- Drizzle schema fragments for platform tables export from the package; the host's `src/db/schema/index.ts` aggregates all packages for one migration history
- Shared test harness (real Postgres/Valkey fixtures) moves to platform testkit; domain tests import it

## Out of Scope

No behavior/spec changes (skip_specs); no tRPC namespace changes; gateway/chatroom/workers/acp/telemetry extractions are separate changes.
