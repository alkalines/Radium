## 1. Pilot

- [ ] 1.1 Add effect (already a server dep via @opencode/codemode) usage scoped to the live fan-out: one ManagedRuntime/scope owned by the live module lifecycle (ports close)
- [ ] 1.2 Reimplement follow/subscription fan-out with Stream + PubSub + scoped subscriptions; keep Lua log append/reads and gap/floor logic byte-compatible
- [ ] 1.3 Keep the previous implementation behind a flag or in git history for one-step rollback; delete it only after the measurement task passes

## 2. Measure and decide

- [ ] 2.1 Run live/log/subscription/ws-bridge test suites on Bun and Node adapters (disconnect resume, gap reset, socket 4401 lifecycle)
- [ ] 2.2 Record: LOC delta, test count/duration, and a fresh-agent readability check (fix a small live bug with/without Effect)
- [ ] 2.3 Decide in design.md outcomes: expand to jobs runner supervision, keep as island, or roll back — with reasons
