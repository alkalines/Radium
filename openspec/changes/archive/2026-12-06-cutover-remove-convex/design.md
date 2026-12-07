# Design

## Context

Cutover is deletion + packaging + documentation. It must land _after_
import-convex-export is proven on a real export, because until then the
Convex backend is the only way back for existing deployments.

## Decisions

- **One origin stays**: web forwards `/api/*` and relays `/api/ws` to the
  server; Caddy may route `/api/*` directly. No CORS/`VITE_*_URL` config.
- **Generated files**: drizzle-kit migrations replace Convex codegen;
  `src/db/schema/auth.ts` stays generated-only via `auth:schema`.
- **Docs describe, specs decide**: rewritten docs link to
  `openspec/specs/*` for behavior and keep only operational/how-to content
  locally (deployment runbook, env examples aligned with executable config).
- **One-shot import stays, no Convex process**: the sole remaining Convex
  touchpoint is data migration into Postgres. The importer
  (`packages/server/src/importer`, `bun run --cwd packages/server import:convex`)
  parses a `convex export` ZIP offline; it needs no backend code and no
  running Convex deployment on the new stack. Producing that export —
  including finishing the Convex-side backfill and `verify*` checks on the
  old deployment — is a one-off operator step against the existing
  deployment, done before importing. Nothing Convex runs in `bun run dev`,
  the Docker images, or compose; `packages/backend` and
  `packages/worker-component` are deleted all the same.
- **Separate entry points**: the full local build includes the infrastructure Compose file and shares its dev project. The default release file references published images only. A standalone all-in-one file selects one service; its existing volume key and filesystem blob default stay compatible. RustFS runs inside the all-in-one under Supervisor alongside real Valkey.
- **Cutover tooling**: bundle the existing offline importer into the server and all-in-one images so the operator can import directly into the same database and blob storage the application will use. The all-in-one import command starts only its storage processes. Keep the source-side backfill in the last pre-cutover checkout; document its exact revision and how to target the source explicitly.
- **Automated cutover**: a host command drives the pinned legacy CLI with explicit connection details and probes the deployed migration queries. Keep source backups and final exports in a private run directory. Wait for the required runners, exhaust the ownership verifiers before plaintext conversions that retire the old tables, and hand the final ZIP to the existing importer. Do not run the old plaintext-write migrations on an already E2EE-cutover source; reject remaining legacy telemetry that the importer would skip. Leave the application stopped for post-import review. There is no startup hook or Convex dependency in the new runtime.

## Risks

- Hidden Convex coupling (type-only imports, worker protocol leftovers):
  the done-check is a full build+test with the packages deleted, not grep.
- Quickstart drift: the compose path is verified on a fresh machine/VM,
  not only on the dev workstation.
