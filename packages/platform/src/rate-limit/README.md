# rate-limit

Named Valkey-backed rate limits ported from the Convex rate-limiter configs: token-bucket/fixed-window counters evaluated in Lua, plus the tRPC middleware that applies a named limit to a procedure.

## Start here

- **Limits:** `limits.ts` (`RATE_LIMITS` and the counter operations).
- **Middleware:** `middleware.ts` (`rateLimit` tRPC middleware).

## Allowed upstream imports

- **Allowed (tier 0, platform):** `ports` only. No allowlisted exceptions.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (no dedicated rate-limit spec).

## Tests

- **Primary:** `rate-limit.test.ts`.

## Start here, not there

- Start in `limits.ts` for limit definitions and `middleware.ts` for application points; do not hand-roll counters in domain code — add a named limit here.
