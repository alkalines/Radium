# system

The health surface: a timeout-bounded Postgres/Valkey reachability probe with no error details, exposed over both HTTP and tRPC for smoke checks and deployment readiness.

## Start here

- **Entry:** `router.ts` (`systemRouter`) and `health.ts` (`checkHealth`, `healthSchema`).

## Allowed upstream imports

- **Allowed (tier 0, platform):** `ports`, `trpc`. No allowlisted exceptions.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (health/boot).

## Tests

- **Primary:** none in-folder; exercised by `../http/app.test.ts` and the server smoke check (`bun run --cwd packages/server smoke`).

## Start here, not there

- Start in `health.ts`; the router is a thin mount. Do not add domain state or error details to health responses — details would leak internals to unauthenticated probes.
