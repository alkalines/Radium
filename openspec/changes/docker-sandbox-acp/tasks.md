## 1. Contract (`packages/contracts/src/acp/`)

- [ ] 1.1 Add the optional `sandbox` block (kit/image reference, in-sandbox launch argv, network allowlist hostnames) to `acpAgentDefinitionSchema`, extend `acpAgentDefinitionError` with the same bounds/style as the existing command/env policy, and prove the signed definition statement covers the new field while absent-field definitions still verify (host backend)
- [ ] 1.2 Add fixed report reason codes for sandbox states (unavailable, too old, create failed, in-sandbox command missing, binding unavailable) to the ACP agent report contract

## 2. Worker spawn backend (`packages/worker/src/acp/`)

- [ ] 2.1 Introduce the launcher seam beside `AcpAgentProcess`: host backend unchanged (`spawn` + host `PATH` resolution); sandbox backend spawns `sbx exec -i <name> <inner argv>` with no TTY, feeding the identical ACP connection, bounded stderr ring, and lifecycle handling
- [ ] 2.2 Implement the sandbox lifecycle: deterministic Radium-owned naming per session, lazy create on first spawn with the session directory mounted at its real path, network policy from the definition allowlist (+ Gateway origin for Gateway-profile), reuse across warm/idle respawns, removal on terminal session close/delete, and startup removal of unbound Radium-owned orphans (leaving foreign sandboxes untouched)
- [ ] 2.3 Enforce no-silent-downgrade and credential rules: missing/outdated `sbx` or failed create/command resolution fails spawn with the fixed reason only; sandbox env filtering excludes `RADIUM_*`, Worker keys/tokens, and the Worker Gateway key, with Gateway reachability only via the declared credential binding or an explicit failure
- [ ] 2.4 Report sandbox availability/version beside agent reports on connect and definition changes (detection only — never install, update, or sign in), keeping host-backend agents unaffected when `sbx` is absent

## 3. Owner surface (web settings)

- [ ] 3.1 Add backend selection to ACP agent settings per the interface-design spec: host backend labelled honestly as host/path-policy execution (not sandboxed), sandbox backend revealing kit, in-sandbox launch command, network allowlist, and credential-binding fields with the Gateway-profile limitation stated
- [ ] 3.2 Surface per-Worker sandbox availability and spawn failure reasons in agent/session state so a missing-`sbx` refusal is actionable ("install sbx on this Worker or switch the agent to host execution"), never a silent fallback

## 4. Verification

- [ ] 4.1 Build the fake-`sbx` harness (argv recorder, no-TTY assertion, stdio proxy to the scripted test agent, create/ls/rm/policy state) and cover: sandboxed initialize/prompt/permission flow equals host flow, reuse vs remove lifecycle, orphan cleanup, no-downgrade refusals, and env filtering asserting no gateway key or `RADIUM_*` value reaches the recorded launch
- [ ] 4.2 Prove preservation: existing ACP config/process/host/lifecycle suites and signed-definition tests stay green (including pre-change definitions verifying and spawning on host), and Gateway/tasks suites are untouched
- [ ] 4.3 Run `bun run typecheck`, targeted lint/format on touched paths, and `openspec validate --all --strict`; document `sbx` as an optional Worker-host install, the in-sandbox-binary requirement, deny-by-default networking, and the loopback-local-AI limitation in the Worker README and ACP settings copy, with real-microVM runs recorded as owner-hardware checks
