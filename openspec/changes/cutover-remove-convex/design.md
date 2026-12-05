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

## Risks

- Hidden Convex coupling (type-only imports, worker protocol leftovers):
  the done-check is a full build+test with the packages deleted, not grep.
- Quickstart drift: the compose path is verified on a fresh machine/VM,
  not only on the dev workstation.
