# trpc

The single tRPC instance and its wiring: request context, session/workspace procedure factories, the WS-over-crossws bridge, and the aggregating `appRouter` that mounts every domain router. Domain routers are mounted here; business logic is not.

## Start here

- **Aggregator:** `router.ts` (`appRouter`, `AppRouter`) — composition root, exempt from the boundary rule.
- **Factories:** `init.ts`, `procedures.ts` (`sessionProcedure` and friends), `context.ts` (request `Services` context), `ws-bridge.ts` (subscription transport over `/api/ws`).

## Allowed upstream imports

- **Allowed (tier 0, platform infra):** all domain routers via `router.ts` only (composition root — exempt from the boundary rule, see the boundary-maps design); `context.ts` imports `auth` session, `ports`, `secrets/store`, and root `env.ts`, with `http/services` and `workers/issuer` as type-only imports.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md); secondary [Live Layer spec](../../../../openspec/specs/live-layer/spec.md) for the WS bridge.

## Tests

- **Primary:** `ws-bridge.test.ts`; procedure factories are covered by every domain router test.

## Start here, not there

- Start in `procedures.ts` for "which procedure factory do I use" and `router.ts` only to mount a new router; do not put domain logic here.
- Do not import domain services from `context.ts`/`procedures.ts` beyond the session/services wiring already there — that is how import circles start.
