## 1. Contracts and signed statements (`packages/contracts`, `packages/crypto`)

- [x] 1.1 Add the optional `sandbox` block (kit/image reference, in-sandbox launch argv, network allowlist hostnames, optional credential-binding declaration) to `acpAgentDefinitionSchema` beside the host launch line, extend `acpAgentDefinitionError` with the same bounds/style as the existing command/env policy, and extend `acpAgentDefinitionStatement` with the sandbox element emitted only when present so stored host-only definitions keep byte-identical signatures (prove with tests: absent unchanged, present differs and verifies, tamper fails)
- [x] 1.2 Add the backend (`host`/`sandbox`) to the ACP session binding statement (appended only for sandbox) and to `createSession` inputs/rows, refusing sandbox bindings for definitions without a sandbox block
- [x] 1.3 Add fixed sandbox reason codes (unavailable, too old, create failed, in-sandbox command missing, binding unavailable, kit unconfigured) to the ACP agent report contract and the spawn-failure error codes, with no free-text reasons
- [x] 1.4 Add `executionTarget` (`host`/`sandbox`, absent = host) to the native Worker selection contracts and sealed task requests, and to the tool approval/grant statements (appended only for sandbox so existing host approvals and grants keep verifying); a target mismatch at the Worker refuses the task

## 2. Shared Worker sandbox module (`packages/worker/src/sandbox/`)

- [x] 2.1 Implement `sbx` detection (`sbx version` parse, minimum 0.39.0, cached per report cycle; detection only — never install, update, or sign in) and the fixed sandbox reason mapping (missing sandbox exits 125, missing in-sandbox command exits 127 where distinguishable)
- [x] 2.2 Implement deterministic Radium-owned naming scoped by Worker id, lazy `sbx create --name … <kit> <real-path>` with deny-by-default posture, per-sandbox `sbx policy allow network --sandbox`, `sbx exec -i` argv construction (never `-t`, explicit `-e` only for policy-allowed env), `sbx rm --force` removal, and startup orphan sweep via `sbx ls -q` that removes only this Worker's unbound sandboxes and leaves foreign ones untouched

## 3. Worker ACP sandbox backend (`packages/worker/src/acp/`)

- [x] 3.1 Introduce the launcher seam beside `AcpAgentProcess`: host backend unchanged (`spawn` + host `PATH` resolution, shared slot process); sandbox backend spawns `sbx exec -i <name> <inner argv>` with the identical ACP connection, bounded stderr ring, and lifecycle handling, keyed per session instead of per slot
- [x] 3.2 Wire the sandbox lifecycle for ACP: lazy create on first spawn for the session with the session directory mounted at its real path, network policy from the definition allowlist, reuse across warm/idle respawns, removal on terminal session close/delete, ephemeral-sandbox probing for capabilities/defaults/session sync with no host fallback, and orphan sweep once the live-session set is known
- [x] 3.3 Enforce no-silent-downgrade and credential rules: missing/outdated `sbx`, failed create, missing in-sandbox command, or Gateway-profile sandbox without a declared credential binding fails spawn/reporting with the fixed reason only; sandbox env filtering excludes host inheritance, `RADIUM_*`, Worker keys/tokens, and the Worker Gateway key
- [x] 3.4 Report sandbox availability/version beside agent reports (and native-kit state) on connect and definition changes, keeping host-backend agents unaffected when `sbx` is absent

## 4. Server wiring: ACP definitions, sessions, reports (`packages/agent-runtime`, `packages/server` schema)

- [x] 4.1 Store and serve the definition sandbox block (`acp_agents` jsonb + generated migration; absent = host-only), verify signatures over the extended statement at save, and pass sandbox report reasons/capability through agent views without new tables, notices, or jobs
- [x] 4.2 Accept the backend at `acp.createSession`, refuse sandbox sessions for definitions without a sandbox block or Workers not reporting availability, and persist/sign the backend on the session row/binding

## 5. Native harness routing (server + contracts + selection)

- [x] 5.1 Persist `executionTarget` on the chat Worker selection (column + generated migration; absent/host default), flow it through draft creation and `chats.setWorker` under existing owner authority, drop the standing Read grant on any target change, preserve it across forks, and re-derive directory/drop grant on Project moves; ACP chats keep refusing all Worker changes
- [x] 5.2 Stamp the stored target into sealed task dispatch (re-checked under the chat row lock, shared by direct and Code Mode calls), include it in tool descriptions honestly (sandbox Bash statelessness, host-not-a-sandbox wording today), and surface the fixed sandbox failure codes as tool results without executing on the host
- [x] 5.3 Carry sandbox capability (available/version/kit) on the Worker presence report into the Worker list views the pickers read, so sandbox choices can be labelled unavailable per Worker

## 6. Worker native sandbox executors (`packages/worker/src/tasks.ts`, `edit/`, `bash/`)

- [x] 6.1 Behind the existing executor seams, execute sandbox-target file mutations inside the per-(chat, directory) sandbox via `sbx exec -i` helpers (create/update content over stdin with create-only semantics, delete, move, parent creation) after host preimage and path-policy re-validation; previews and reads keep today's host computation over the mounted directory
- [x] 6.2 Execute sandbox-target Bash stateless per call via `sbx exec -i -w <directory> … sh -c`, preserving exit status and bounded output, with cwd reset per call and no shell-state retention; on timeout kill the local attach, mark the sandbox dirty, and remove/recreate it on next use
- [x] 6.3 Enforce signed-target matching in task authorization (preview/apply target stickiness, grant/approval target verification), lifecycle by idle expiry/backend flip/shutdown/orphan sweep, minimal guest env (no host inheritance, no `RADIUM_*`, no Worker keys/tokens), Worker-configured kit (default built-in `shell`) and deny-by-default networking, with fixed codes and never a host fallback

## 7. Owner surface (web settings and session pickers)

- [x] 7.1 Add the sandbox block beside the host launch line in ACP agent settings per the interface-design spec: host labelled honestly as host/path-policy execution (not sandboxed), sandbox revealing kit, in-sandbox launch command, network allowlist, and credential-binding fields with the Gateway-profile limitation stated; the disable-toggle save path must not strip the block
- [x] 7.2 Add `<Name> · Sandbox` (and Gateway+sandbox where offered) picker entries with per-Worker availability reasons, wired through session creation/tab state so the backend is chosen before the first message and locked for the Session; surface missing-`sbx`/too-old/binding refusals actionably, never as silent host fallback
- [x] 7.3 Add the Host/Sandbox execution-target choice to the Run target picker's Worker section for built-in drafts and saved chats (staged in draft tab state, persisted on the chat, unavailable-labelled per Worker capability), sign/read-grant the target in the web authorization flow, and state containment honestly in approval prompts per backend

## 8. Verification

- [x] 8.1 Build the fake-`sbx` harness (argv recorder with no-TTY and no-secret assertions, create/ls/rm/policy state, stdio proxy to the scripted ACP agent and to a real `sh`/file helpers) and cover: sandboxed ACP initialize/prompt/permission equals host flow, per-session picker/backend binding tamper refusal, ephemeral probing, reuse vs remove lifecycle, orphan cleanup, no-downgrade refusals, env filtering asserting no gateway key or `RADIUM_*` value reaches the recorded launch, native preview→apply stickiness and backend-flip refusal, and grant invalidation on target flip
- [x] 8.2 Prove preservation: existing ACP config/process/host/lifecycle suites, signed-definition tests (including pre-change definitions verifying and spawning on host), sealed-task worker suites, and Gateway suites stay green; run focused unit suites for touched packages and report Docker/`sbx`-backed verification as blocked on the user-run command where it applies
- [x] 8.3 Run `bun run typecheck`, targeted lint/format on touched paths, `bun run --cwd apps/web vite:build` for web changes, and `openspec validate --all --strict`; document `sbx` as an optional Worker-host install (≥0.39.0), the kit/in-sandbox-binary requirement, deny-by-default networking, stateless sandbox Bash, the host-side preview residual, and the loopback limitation in the Worker README and settings copy, with real-microVM runs recorded as owner-hardware checks
