# auth

Better Auth + OPAQUE wiring: sessions and cookies in Valkey, ingress IP/body policy, rate limits, and password-reset links. Its `readSession` is the identity source other domains consume, and sign-up runs inside a shared Drizzle transaction so E2EE hooks can write identity records atomically.

## Start here

- **Entry service:** `auth.ts` (`createAuth`/`createAuthOptions`, mounted at `/api/auth/*` in `http/app.ts`, built once in `http/services.ts`) — read this before touching any flow.
- **Session/identity:** `session.ts` (`readSession`, `Identity`) — the contract tRPC, HTTP routes, and live sockets depend on.
- **Policy/wiring:** `ingress.ts` (`prepareAuthRequest`), `password-reset.ts`, `transaction.ts` (`shareAuthTransactions`/`authDatabase`).

## Allowed upstream imports

- **Allowed (tier 0, platform):** `ports`, `db`, `secrets` (via services), `rate-limit`, `logging`, `live`, `jobs`, `trpc`, `http/client-address`, `workspaces` schema, and the root `env.ts`.
- **Allowlisted exception:** `e2ee/hooks` from `auth.ts` — sign-up must create sealed E2EE identity material inside the auth transaction; removed when the platform/auth extraction (`extract-platform-package`) separates the hook seam.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) — authentication and OPAQUE invariants; secondary [E2EE spec](../../../../openspec/specs/e2ee/spec.md) for the sign-up hook.

## Tests

- **Primary:** `auth.test.ts` (ingress, password reset, session); most other domain tests build sessions through `../test/auth.ts` (`getTestServices`).

## Start here, not there

- Start in `auth.ts` + `session.ts`; do not start in `schema-generation.ts` (a static instance for `auth:schema` codegen only, never a runtime entrypoint) or in the generated `db/schema/auth.ts`.
- Do not import domain routers or services from here; if a flow needs another domain, it belongs behind the E2EE hook seam above, not a new direct import.
