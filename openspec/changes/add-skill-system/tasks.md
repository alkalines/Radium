# Tasks

## 1. Contracts and storage

- [ ] 1.1 Add sealed task kinds (`discover_skills`, `read_skill_resource`, `install_skill`, `trash_skill`, `restore_skill`) with bounded inputs/outputs/timeouts and the grant `skillScopes` allowance in `packages/contracts/src/worker/tasks.ts`
- [ ] 1.2 Register the `skills` built-in tool set (default on, persisted id, enable/disable encoding) in `packages/contracts/src/chatroom/tools.ts`
- [ ] 1.3 Add `workspace_skill_states` schema fragment in platform, aggregate in server schema index, and generate the migration with `db:generate`

- [ ] 1.4 Extend the sealed file read receipt with optional bounded project-relative instruction entries, preserving compatibility with Workers that omit them

## 2. Worker execution

- [ ] 2.1 Implement confined skill-root resolution (selected directory + home roots, realpath/symlink confinement) and `AGENTS.md` location selection in `packages/worker`
- [ ] 2.2 Implement `discover_skills` and `read_skill_resource` execution under the standing Read grant
- [ ] 2.3 Implement `install_skill` with server-constructed extraneous-free argv, `--copy` universal-target install, dedicated timeout/output bounds, and no automatic rerun of claimed tasks
- [ ] 2.4 Implement `trash_skill`/`restore_skill` moves confined to the scope trash roots

- [ ] 2.5 Discover nested `AGENTS.md` nearest-first on successful reads under the same grant and execution target, preserving the file result on discovery failure

## 3. Chatroom integration

- [ ] 3.1 Add the frontmatter parser/validator and skill catalog types in `packages/chatroom/src/chats/skills.ts`
- [ ] 3.2 Add `SkillSourcePort` to chatroom deps and wire it in server `http/services.ts` to the agent-runtime implementation (parallel project/user discovery, system assets, first-wins merge)
- [ ] 3.3 Append AGENTS.md (32 KiB combined cap, user-then-project) and catalog sections after the orientation in `chatSystemPrompt`, including the system-prompt-disabled fallbacks
- [ ] 3.4 Build the `load_skill` tool in `tools/runtime.ts` (direct and CodeMode-callable, selectable `skills` set, fixed errors for unknown/disabled/shadowed names)
- [ ] 3.5 Ship the built-in `radium-playground` system skill documenting only existing `radium_bash`/`tools.radium.*` operations
- [ ] 3.6 Add owner-only skill-state procedures (list merged with discovery, disable/enable, trash/restore delegation, install fan-out with per-Worker results)

- [ ] 3.7 Forward read metadata through agent-runtime for direct and Code Mode calls, inject bounded guidance before the next step and deduplicate against authorized model-visible sealed history

## 4. Web Settings and chat trace

- [ ] 4.1 Add the workspace Settings Skills list (Worker picker, scope tags, enable/disable switches, read-only for members)
- [ ] 4.2 Add the install dialog (source, optional skill name, user/project scope, Project folder, Worker multi-select, approval confirmation) and trash/restore actions
- [ ] 4.3 Verify the surface follows the interface-design spec (semantic tokens, Group/Row primitives, no raw skill bodies)

- [ ] 4.4 Render one loaded-instruction trace per newly delivered relative path without showing its body

## 5. Verification

- [ ] 5.1 Unit tests: frontmatter validation, precedence/shadowing, AGENTS.md merge+cap, prompt-section ordering and disabled-prompt fallbacks, load_skill error cases
- [ ] 5.2 Worker tests: root confinement, symlink escape, grant scope refusal, install argv construction, trash/restore round-trip, claimed install not rerun
- [ ] 5.3 Integration tests vs real Postgres/Valkey: disable persistence across turns, owner-only writes, member catalog contains system skills only
- [ ] 5.4 Test nested discovery over sealed Worker transport: ancestor ordering, sibling exclusion, missing files, envelope limits, revoked grants, symlink escape and sandbox isolation
- [ ] 5.5 Verify direct and discarded Code Mode reads, concurrent deduplication, trace redaction, stable prompt prefix, sealed replay, history removal and member or target changes
- [ ] 5.6 Run package typechecks, focused test suites, and `openspec validate --all --strict`; fix spikes (skills CLI universal agent id/audit flags, telemetry env) and record outcomes in design.md
