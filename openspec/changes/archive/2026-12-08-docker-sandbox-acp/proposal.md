# Proposal: ACP agents and native tool execution in Docker Sandboxes

## Why

Today every execution path runs on the Worker host with the Worker's OS permissions: external ACP agents spawn as host processes, and the built-in (native) harness's file/Bash tools execute on the host too — the session directory is a path-policy boundary, explicitly not a sandbox, so an agent that goes wrong can touch the whole machine. Docker Sandboxes (`sbx`) now offers the missing primitive: a per-session microVM with its own kernel and Docker daemon, its own network policy, a host workspace mounted at its real path, and a supported way to run commands inside it over stdio (`sbx exec -i`). This change lets an owner opt specific executions into that boundary — ACP agents per session and the built-in harness's tools per chat — without making `sbx` a requirement for anyone else.

## What Changes

- A signed ACP agent definition gains an optional sandbox block (kit/image reference, in-sandbox ACP launch command, network allowlist) alongside its existing host launch line; a definition may carry both, and the session picker offers the agent's normal (host) and sandbox forms as distinct entries, like the existing Gateway entries. Absent a sandbox block the session runs on the host exactly as today, and the chosen backend is signed into the session binding so it cannot be swapped after creation.
- On a Worker with `sbx` installed, a sandbox-backend ACP agent spawns as `sbx exec -i <sandbox> <launch command>` speaking the same ACP stdio protocol the host already supports — same frames, interactions, warmth, and command claiming; only the process's containment changes. The sandbox for a session is created on first spawn with the session directory mounted at its real path, reused across warm restarts, and removed when the session ends.
- The built-in harness gains a per-chat execution target (host by default): when a chat selects sandbox execution, the Worker's file writes and Bash/terminal commands proxy through `sbx exec` into a per-(chat, directory) sandbox created from the Worker's configured kit (built-in `shell` by default), mounted at the same real path, while the model loop stays server-side and edit previews keep being computed host-side without touching disk. The target lives on the chat's persisted Worker selection, is chosen in the Run target picker's Worker section, and is signed into tool approvals and the standing Read grant so it cannot be downgraded after approval.
- Workers without `sbx` are first-class: they report sandbox availability honestly, host-backend agents and chats run as today, and anything that _requires_ a sandbox fails with an explicit fixed reason — it never silently downgrades to host execution, because the owner asked for isolation and a silent downgrade would defeat it.
- Host credentials do not enter the VM: Worker keys, `RADIUM_*` values, and the Worker Gateway key are never placed in the sandbox environment; Gateway-profile sandboxed agents reach the Gateway through the sandbox's credential binding/network policy or fail explicitly, and the network policy defaults to deny except hosts the definition (ACP) or Worker configuration (native) allows.
- The host backend is labelled honestly everywhere it appears (settings, pickers, approvals, docs): it is filesystem/path-policy confinement on the owner's machine, not a sandbox.

## Out of Scope

- Cloud Docker Sandboxes (Docker-managed remote compute, `sbx move`, the Sandboxes API/SDK): this change covers local `sbx` on the Worker machine only, and introduces no hosted service.
- A generic container-per-agent backend: plain Docker containers are not the fallback (the owner-confirmed fallback where `sbx` is absent is today's host/filesystem execution); a future container backend would need its own change and threat analysis.
- Installing `sbx`, kits, or in-sandbox binaries for the owner: the Worker detects and reports, the owner (or kit publisher) provisions; detection never downloads.
- Running the built-in harness's model loop or its hashline edit engine inside the sandbox: generation stays server-side, and edit preview computation stays host-side (it writes nothing to disk); file mutations and Bash are what proxy through the VM in this change.
- Reaching host-loopback local-AI engines from inside a sandbox (the `local-ai-engines` change serves loopback on the host; letting a microVM reach it is a separate networking decision).
- Multi-sandbox pooling/performance work beyond one sandbox per ACP session and per native (chat, directory) session lifecycle.

## Capabilities

### New Capabilities

- None: sandbox execution is a backend of the existing ACP spawn lifecycle and of the existing per-chat Worker tool selection.

### Modified Capabilities

- `acp`: agent definitions gain a signed optional sandbox block beside the host launch line; the session picker gains sandbox entries; spawning, availability reporting, credential/env handling, and session lifecycle gain sandbox-aware behavior with explicit no-silent-downgrade semantics, while host execution remains the default and is never described as a sandbox.
- `chatroom`: a native chat's persisted Worker selection gains an execution target (host/sandbox) that tool dispatch stamps into sealed tasks and that approvals/grants sign; changing it applies between turns and invalidates the standing Read grant.
- `worker-backend`: Workers report Docker Sandboxes (`sbx`) availability/version beside agent and presence reports and manage sandboxes as owned local child processes for both ACP sessions and sealed native tasks; no new listener, downlink notice, or server-side sandbox state is introduced.
- `interface-design`: the Run target picker's Agent entries gain sandbox forms, its Worker section gains the native execution-target choice, and approval/picker copy states containment honestly per backend.

## Impact

- Contracts: `packages/contracts/src/acp/contract.ts` agent definition schema and its signed statement gain the optional sandbox block (absent = host-only definition, backwards compatible with stored definitions), the session binding gains the backend, and report reasons gain fixed sandbox codes; `packages/contracts/src/worker/chat-tools.ts` and `tasks.ts` gain the per-chat execution target on selections, sealed requests, and the signed approval/grant statements (absent = host, so stored grants and in-flight approvals keep verifying unless the sandbox target is chosen).
- Worker: a shared sandbox module (`packages/worker/src/sandbox/`) owns `sbx` detection, create/exec/reuse/remove, deterministic Radium-owned naming, network policy, and startup orphan cleanup; the ACP host learns the `sbx exec -i` per-session launch path beside today's shared host slots, and the sealed-task executors learn sandbox file-write and Bash execution behind the existing `EditExecutor`/`BashExecutor` seams.
- Server/web: agent settings gain the sandbox block beside the host launch line with honest backend labelling, the session pickers gain the sandbox choices (Agent entries for ACP, Worker-section target for native), availability reasons surface the missing-`sbx` case per Worker, and no new server tables appear (sandbox state stays Worker-local; only the definition block and the per-chat target are stored).
- Verification is a fake-`sbx`-binary harness (argv/stdin/stdout recording, scripted ACP agent and in-sandbox shell/file helpers inside) plus the existing ACP and sealed-task suites staying green; real `sbx` microVM runs are owner-hardware checks, reported as such, because CI and agent terminals have no Docker Sandboxes.
