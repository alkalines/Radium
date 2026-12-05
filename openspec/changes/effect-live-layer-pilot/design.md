# Design

## Context

The live log's cross-process half (Valkey Lua append, floor/gap semantics)
is already correct and tested; the in-process half (waking followers,
replay+tail, socket registry) is hand-rolled concurrency. Effect is piloted
only on the second half.

## Decisions

- **Island, not foundation**: Effect types must not leak into ports,
  contracts, or tRPC procedures. `runPromise` happens at the module edge.
- **Behavior parity is the contract**: same topics, offsets, reset
  semantics, and close codes; existing tests are the specification.
- **Rollback is designed in**: the old fan-out remains until measurements
  pass; switching is a small, local diff.

## Risks

- Runtime lifecycle bugs (scope leaks on reconnect storms) — covered by
  soak-style repetition of the disconnect tests.
- Agent readability cost measured explicitly; a failed readability check
  is grounds to roll back even if tests pass.
