# Design

## Context

`createCompletion(deps, …)` and `GatewayDeps {db, kv, secrets, env}` are the
existing seam — good, but `env.BETTER_AUTH_SECRET` (session-hash derivation)
and the concrete telemetry import must become injected values/ports.

## Decisions

- **Capture as a port**: `capture?: (start) => CaptureHandle` supplied by
  observability; absent means no capture (same semantics as today).
- **Store stays Drizzle in the shipped adapter**; a coarse `GatewayStore`
  port is defined only at the seams an embedder would vary (routable set,
  record completion). No generic repository layer.
- **Hash secrets arrive as config values** in deps, not as `ServerEnv`.

## Risks

- Benchmarks are the regression tripwire for routing; keep scripts/bench-gateway.ts working against the package.
