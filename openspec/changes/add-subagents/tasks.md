# Tasks

## 1. Storage and contracts

- [ ] 1.1 Add `chats.parent_chat_id`/spawn linkage, `subagent_runs`, `subagent_messages` + deliveries, and `subagent_model_pool` schema fragments with migrations
- [ ] 1.2 Add provisional-epoch custody fields/wraps to chat-key storage and the `subagentParentChatId` grant scope in contracts
- [ ] 1.3 Extend `radium_bash` contract with the `subagent` virtual operations (spawn/wait/result/list/cancel/message, `--input` JSON) and CodeMode `tools.radium.subagents.*` function signatures

## 2. Spike: runner extraction and provisional verification

- [ ] 2.1 Spike: extract the shared built-in turn core from `handleChatTurn` (or record the parallel-runner fallback) with existing turn tests green
- [ ] 2.2 Spike: verify Worker receipt/grant verification against provisional recipients and descendant reads in worker `tasks.ts`/`keys.ts`; amend design.md with the chosen gating before proceeding

## 3. Chatroom subagent service

- [ ] 3.1 Implement spawn (child chat + provisional keys + copied selections + run row + detached runner start, 8-active cap) in `chats/subagents.ts`
- [ ] 3.2 Implement the child turn runner: role instructions, child inventories per role (no `question`, no subagent surfaces), child capture context, seal-and-finish into the child chat
- [ ] 3.3 Implement wait/result/list/cancel with timeout/abort semantics and status CAS transitions, plus restart reaping to `interrupted`
- [ ] 3.4 Wire `tools.radium.subagents.*` into the CodeMode radium namespace and `radium subagent` into `radium_bash`, both excluded from child inventories and from the direct tool list
- [ ] 3.5 Implement model-pool selection (role weights, auto cost-economy, tie-breaks, in-pool override, inherit fallback), the owner `subagentConcurrency` setting (default 8), and owner pool/score procedures reusing gateway routability validation

## 4. IRC coordination

- [ ] 4.1 Implement message send with per-recipient sealed copies and broadcast fan-out, plus unread queries per chat
- [ ] 4.2 Add the `prepareStep` inbox drain to both the HTTP turn and the subagent runner (mark read only once injected)
- [ ] 4.3 Ship the `radium-subagents` system skill (roles, task writing, wait discipline, IRC + question-request pattern, cost awareness) gated on surface availability

## 5. Worker and E2EE

- [ ] 5.1 Accept descendant reads under `subagentParentChatId` grants; refuse non-descendant/other-worker/other-directory reads
- [ ] 5.2 Surface general-subagent approvals in the child chat interaction store with expiry-fails-call behaviour
- [ ] 5.3 Implement provisional custody wrap creation at spawn and the lazy client bind on first open (workspace-row serialised, concurrent-open safe)

## 6. Web surfaces

- [ ] 6.1 Add the parent subagent tray (RunState, role/model/elapsed/cost, approval and question-request states, live invalidation updates)
- [ ] 6.2 Add the subagent banner with Back-to-parent and the read-only IRC panel (parent and child variants)
- [ ] 6.3 Add per-subagent cost breakdown to tray/banner and descendant rollup to the parent cost tracker; exclude subagent chats from Home lists
- [ ] 6.4 Add owner pool/score editing to Models settings (0.5-step scores, unrated state, auto cost-economy display) plus the concurrency setting control (default 8)

## 7. Verification

- [ ] 7.1 Unit tests: lifecycle (spawn/wait/timeout/cancel/reap), role inventory exclusion tables, IRC read-once delivery, model-selection table, cost rollup arithmetic
- [ ] 7.2 Worker/E2EE tests: descendant grant accept/refuse, provisional receipt gating per spike outcome, concurrent lazy bind
- [ ] 7.3 Integration tests vs real Postgres/Valkey (+ paired Worker for sealed paths): enterable subagent Tab flow, approval in subagent view, Activity totals incl. descendants, private-parent telemetry filtering
- [ ] 7.4 Run affected typechecks/tests, web build/tests, lint/format on touched paths, and `openspec validate --all --strict`
