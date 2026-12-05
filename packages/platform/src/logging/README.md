# logging

Bounded, non-fatal operational logging: best-effort server-side event logging (failures never fail the request) and a rate-limited ingest/read router where the actor is the session user. Operational logging is separate from telemetry capture and analytics, and excludes secrets/prompts/responses by default.

## Start here

- **Server logger:** `server.ts` (`logOperationalEvent`, `logger`) — what domain code calls.
- **Entry router:** `router.ts` (`loggingRouter` — ingest and owner reads).

## Allowed upstream imports

- **Allowed (tier 0, platform):** `db`, `rate-limit/middleware`, `trpc`. No allowlisted exceptions.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (operational logging; no dedicated logging spec).

## Tests

- **Primary:** `contract.test.ts`; **also:** `router.test.ts`.

## Start here, not there

- Start in `server.ts` for producer questions and `router.ts` for ingest/read questions; do not start here for audit/telemetry questions — that is `telemetry/`.
- Keep logging failures non-fatal and payloads bounded; do not log secrets, prompts, or responses.
