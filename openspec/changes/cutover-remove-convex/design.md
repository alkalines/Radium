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

## Risks

- Hidden Convex coupling (type-only imports, worker protocol leftovers):
  the done-check is a full build+test with the packages deleted, not grep.
- Quickstart drift: the compose path is verified on a fresh machine/VM,
  not only on the dev workstation.
