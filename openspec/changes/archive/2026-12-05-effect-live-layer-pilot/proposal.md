# Pilot Effect in the live layer fan-out

## Why

Effect (effect.website) was evaluated during planning: not as a wholesale
foundation (zod contracts, Drizzle, tRPC, AI SDK stay), but as an internal
runtime where scoped resources, streams, and supervision dominate. The live
layer is the best pilot: hand-rolled replay/tail/gap following, one bus
subscriber per process, and socket lifecycle are exactly Stream/PubSub/Scope
territory. This change pilots it behind the existing ports with a rollback.

## What Changes

- Reimplement in-process fan-out (bus wake → local followers) with Effect Stream/PubSub/Scope inside the live module only
- Optionally: jobs runner supervision (queues/schedules) — only if the fan-out pilot succeeds first
- The ports interfaces (kv/bus/log semantics incl. gaps, close, caps) and all public behavior stay identical; Effect runtime confined to the pilot module with runPromise at its edge
- Measure: existing live tests on Bun+Node, code size, and agent readability/time-to-edit on a follow-up live bugfix

## Out of Scope

No Effect Schema (zod contracts stay); no tRPC/Drizzle/AI SDK replacement; no Effect in other packages; public APIs unchanged (skip_specs).
