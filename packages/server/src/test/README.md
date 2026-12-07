# test

Shared test harness helpers (not a domain): test services/ports wiring, authenticated callers, sealed-name and E2EE fixtures, and per-domain seeding helpers that most `bun test` suites build on. Helpers here may wire any domain — that is their job.

## Start here

- **Wiring:** `services.ts`, `database.ts`, `http.ts`, `auth.ts` (`getTestServices`).
- **Fixtures:** `e2ee.ts`, `chats.ts`, `workers.ts`, `telemetry.ts`, `sealed-name.ts`.

## Allowed upstream imports

- **Allowed (test harness, exempt from the boundary rule):** any domain, `ports`, `trpc`, `db`, and root `env.ts` — this folder exists to compose them for tests. Production code must never import from `test/`.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (test services run against the real compose Postgres/Valkey).

## Tests

- **Primary:** none in-folder; consumed by every domain suite (e.g. `../auth/auth.test.ts`, `../gateway/gateway.test.ts`).

## Start here, not there

- Start in `services.ts`/`auth.ts` when a test needs a caller or services; do not copy harness wiring into a domain test — extend these helpers instead.
- Do not import this folder from production code; the boundary rule flags only `packages/server/src` cross-domain imports, and `test/` is the sanctioned wiring exception.
