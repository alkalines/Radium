# Design

## Context

Platform is the bottom of the DAG everything else will import. The current
`src/http/services.ts` singleton and `src/trpc/context.ts` (which imports
`WorkerIssuer` from workers) are the two coupling points to invert.

## Decisions

- **Ports as interfaces, factories over singletons**: packages expose
  `createX(deps)` factories; the host's `createServices` remains the one
  composition root. No package reads process globals or env directly
  (env arrives via deps), so CLI/tests can wire alternatives later.
- **One migration history**: drizzle-kit config stays in the host; packages
  export schema fragments only. Cross-package FKs remain possible in the
  monolith host; packages must not assume them (ids are text columns).
- **tRPC instance**: exported from platform; domain routers build on it.
  Context carries ports + injected verifiers (session reader, worker token
  verifier) as interfaces implemented by auth/workers packages.

## Risks

- Circular imports surfacing only at runtime (Bun ESM): the boundary lint
  from package-boundary-maps runs against packages, not folders.
- Test harness duplication: move once to platform testkit; forbid new
  per-domain copies.
