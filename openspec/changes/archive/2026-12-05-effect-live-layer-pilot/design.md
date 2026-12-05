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

## Outcomes (measured 2026-12-05 during apply)

**Decision: keep Effect as an island in `packages/platform/src/live/follow.ts` only; do not expand to the jobs runner in this change.** Parity held and the readability probe showed no cost at its small sample size, but that evidence is too thin (one bug, one fresh agent per version) to justify supervising the jobs runner; expansion needs its own change with stronger evidence. Rollback from here is reverting this change: `log.ts` Lua, topics, offsets, and all public signatures are untouched (0-line diff to `log.ts`), so there is no data or config migration to undo.

What shipped, including two deviations from the task wording that the apply surfaced: `effect` is now a direct dependency of `packages/platform` (pinned `4.1.0`, matching server/backend) because the live layer moved to platform after this proposal was written and platform cannot import server — the alternative would leak Effect types into the ports, which the decisions above forbid. The scope is per-follower rather than one process-wide `ManagedRuntime`: `Stream.toAsyncIterable` opens a scope per iterator, `Stream.unwrap` acquires the sliding `PubSub` subscription and the bus listener (`Effect.acquireRelease`) inside it, and ending, aborting, or `return()`-ing the generator closes it and unsubscribes; a process-wide runtime would need a dispose hook that `Ports` does not offer, and adding one changes the ports interface, which is out of scope. Wakes are a `PubSub.sliding(1)` (coalescing is safe because each follower re-reads its own offset range — the same information-theoretically as the old `woken` boolean), raced against `Effect.sleep(pollMs)` and the abort signal; the page step waits at the _start_ of the next step after a short page so entries are never delayed behind a wake. The pre-pilot implementation ran behind `RADIUM_LIVE_FOLLOW_EFFECT=0` during measurement and was then deleted (task 1.3); git history is the rollback.

Measurement (tasks 2.1/2.2), all against the real Valkey/Postgres services: the platform `log` + `chat-streams` suites passed 23/23 with 72 expects in both modes (legacy 204 ms, Effect 213 ms — dominated by the real-expiry test's polling loop), and the server `live/subscription` + `trpc/ws-bridge` suites passed 13/13 in both modes (3.68 s / 3.70 s); the Effect mode then passed three consecutive soak reruns of the subscription and log suites. The full suites in Effect mode passed too (platform 88 pass / 2 skip — the S3 blob variant was skipped because no RustFS endpoint was reachable and Docker was not run by the agent; server 455 pass / 9 skip / 0 fail). Both port adapters were exercised because `log.test.ts` iterates the Bun and Node adapters; the tests themselves run under `bun:test`, and the repo has no Node-runtime test runner, so Node-runtime execution of `follow.ts` itself was not separately run. A scratch parity check (counting bus subscribe/unsubscribe calls, small-batch replay) initially caught a real bug the suites missed — checking `closed` before the full-page continuation ended the follow after the first full page on an already-closed topic — which is now fixed in the same check order as the legacy follower and covered by a new regression test in `log.test.ts` ("a follower reads past full pages on an already-closed topic", both adapters); the scratch check also confirmed unsubscribe exactly once on natural close, on generator `return()`, and on abort, in both implementations.

Size and readability: `follow.ts` grew from 96 to 173 lines (+77), so the pilot buys scoped lifecycle and wake coalescing with structure, not brevity. The fresh-agent probe gave two fresh subagents the same planted ordering bug (one per implementation, snippets with the bug reintroduced, reply-only patches): both found the root cause in one pass and sketched adequate regression tests; the legacy patch was the exact two-line reorder, the Effect patch gated `closed` on a short page (correct, marginally less direct). At n=1 per version on one bug class this shows no readability cost but proves little — the Effect version does require `paginate`/`Option`/scope vocabulary — so it supports keeping the island, not expanding it.
