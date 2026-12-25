# Tasks

## 1. Contracts and storage

- [x] 1.1 Add sealed task kinds (`discover_skills`, `read_skill_resource`, `install_skill`, `trash_skill`, `restore_skill`) with bounded inputs/outputs/timeouts and the grant `skillScopes` allowance in `packages/contracts/src/worker/tasks.ts`
- [x] 1.2 Register the `skills` built-in tool set (default on, persisted id, enable/disable encoding) in `packages/contracts/src/chatroom/tools.ts`
- [x] 1.3 Add `workspace_skill_states` schema fragment in platform, aggregate in server schema index, and generate the migration with `db:generate`

- [x] 1.4 Extend the sealed file read receipt with optional bounded project-relative instruction entries, preserving compatibility with Workers that omit them
- [x] 1.5 Add Settings-specific signing and AAD contracts, agent-runtime `worker_skill_tasks` storage and generated migration for transient chat-free dispatch

## 2. Worker execution

- [x] 2.1 Implement confined skill-root resolution (selected directory + home roots, realpath/symlink confinement) and `AGENTS.md` location selection in `packages/worker`
- [x] 2.2 Implement `discover_skills` and `read_skill_resource` execution under the standing Read grant
- [x] 2.3 Implement `install_skill` with server-constructed extraneous-free argv, `--copy` universal-target install, dedicated timeout/output bounds, and no automatic rerun of claimed tasks
- [x] 2.4 Implement `trash_skill`/`restore_skill` moves confined to the scope trash roots

- [x] 2.5 Discover nested `AGENTS.md` nearest-first on successful reads under the same grant and execution target, preserving the file result on discovery failure
- [x] 2.6 Wire Settings dispatch, claim, completion and cleanup through agent-runtime and Worker transport, verifying short-lived metadata-only discovery permissions and per-Worker mutation approvals

## 3. Chatroom integration

- [x] 3.1 Add the frontmatter parser/validator and skill catalog types in `packages/chatroom/src/chats/skills.ts`
- [x] 3.2 Add `SkillSourcePort` to chatroom deps and wire it in server `http/services.ts` to the agent-runtime implementation (parallel project/user discovery, system assets, first-wins merge)
- [x] 3.3 Append AGENTS.md (32 KiB combined cap, user-then-project) and catalog sections after the orientation in `chatSystemPrompt`, including the system-prompt-disabled fallbacks
- [x] 3.4 Build the `load_skill` tool in `tools/runtime.ts` (direct and CodeMode-callable, selectable `skills` set, fixed errors for unknown/disabled/shadowed names)
- [x] 3.5 Ship the built-in `radium-playground` system skill documenting only existing `radium_bash`/`tools.radium.*` operations
- [x] 3.6 Add owner-only skill-state procedures (list merged with discovery, disable/enable, trash/restore delegation, install fan-out with per-Worker results)

- [x] 3.7 Forward read metadata through agent-runtime for direct and Code Mode calls, inject bounded guidance before the next step and deduplicate against authorized model-visible sealed history

## 4. Web Settings and chat trace

- [x] 4.1 Add the workspace Settings Skills list (Worker picker, scope tags, enable/disable switches, read-only for members)
- [x] 4.2 Add the install dialog (source, optional skill name, user/project scope, Project folder, Worker multi-select, approval confirmation) and trash/restore actions
- [x] 4.3 Verify the surface follows the interface-design spec (semantic tokens, Group/Row primitives, no raw skill bodies)

- [x] 4.4 Render one loaded-instruction trace per newly delivered relative path without showing its body
- [x] 4.5 Sign scoped Settings discovery permissions and exact per-Worker mutation approvals without a chat selection

## 5. Verification

- [x] 5.1 Unit tests: frontmatter validation, precedence/shadowing, AGENTS.md merge+cap, prompt-section ordering and disabled-prompt fallbacks, load_skill error cases
- [x] 5.2 Worker tests: root confinement, symlink escape, grant scope refusal, install argv construction, trash/restore round-trip, claimed install not rerun
- [x] 5.3 Integration tests vs real Postgres/Valkey: disable persistence across turns, owner-only writes, member catalog contains system skills only
- [x] 5.4 Test nested discovery over sealed Worker transport: ancestor ordering, sibling exclusion, missing files, envelope limits, revoked grants, symlink escape and sandbox isolation
- [x] 5.5 Verify direct and discarded Code Mode reads, concurrent deduplication, trace redaction, stable prompt prefix, sealed replay, history removal and member or target changes
- [x] 5.6 Run package typechecks, focused test suites, and `openspec validate --all --strict`; fix spikes (skills CLI universal agent id/audit flags, telemetry env) and record outcomes in design.md
- [x] 5.7 Verify chat-free multi-Worker management over sealed transport, metadata-only discovery, expiry, replay refusal, cross-context isolation and absence of chat receipts
