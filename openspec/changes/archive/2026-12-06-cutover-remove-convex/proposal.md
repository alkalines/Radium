# Cut over: remove Convex, package, rewrite ops docs

## Why

T12 of the former rewrite plan: once the importer exists, the frozen Convex
backend (`packages/backend`, `packages/worker-component`) and every Convex
dependency must go, the Docker/compose packaging must be rebuilt around the
new server, and `AGENTS.md` rewritten for the new stack. Until this lands,
the repo carries two backends and a stale architectural story.

## What Changes

- Delete `packages/backend` and `packages/worker-component`, all Convex dependencies, env vars, dev scripts, and remaining type-only `backend/*` imports
- Separate Compose entry points for dev infrastructure, a full local build, published multi-service images, and a published all-in-one image. Keep the offline migration usable with the deployed Postgres and blob store.
- Add an explicit operator command that detects a configured legacy Radium source and orchestrates the source backfills, verification, backup, export, and destination import.
- Rewrite architecture/deployment/API/Worker/ACP transport docs against specs + code (most domain docs are already OpenSpec stubs)
- Rewrite `AGENTS.md`: commands/setup, wiring/ownership (server domains, tRPC, ports, live layer), verification (real Postgres/Valkey), authorization (drop legacy bridge, keep invariants), deployment/generated files (drizzle-kit)

## Out of Scope

No data migration logic (that is import-convex-export); no edge presets (edge-presets); no behavior changes to server domains beyond dependency removal.
