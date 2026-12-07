# Proposal: ACP agents in Docker Sandboxes

## Why

Today every ACP agent process runs on the Worker host with the Worker's OS permissions — the session directory is a path-policy boundary, explicitly not a sandbox, so an agent that goes wrong can touch the whole machine. Docker Sandboxes (`sbx`) now offers the missing primitive: a per-agent microVM with its own kernel and Docker daemon, its own network policy, and a supported way to run an ACP agent inside it over stdio (`sbx exec -i`). This change lets an owner opt specific ACP agents into that boundary without making `sbx` a requirement for anyone else.

## What Changes

- A signed ACP agent definition gains an optional sandbox block (backend selection plus the Docker Sandboxes kit/image, in-sandbox ACP launch command, and network allowlist); absent means today's host ("filesystem") execution, so existing definitions behave exactly as before.
- On a Worker with `sbx` installed, a sandboxed agent spawns as `sbx exec -i <sandbox> <launch command>` speaking the same ACP stdio protocol the host already supports — same frames, interactions, warmth, and command claiming; only the process's containment changes. The sandbox for a session is created on first spawn with the session directory mounted at its real path, reused across warm restarts, and removed when the session ends.
- Workers without `sbx` are first-class: they report sandbox availability honestly, host-backend agents run as today, and a definition that _requires_ a sandbox fails spawning with an explicit reason — it never silently downgrades to host execution, because the owner asked for isolation and a silent downgrade would defeat it.
- Host credentials do not enter the VM: Worker keys, `RADIUM_*` values, and the Worker Gateway key are never placed in the sandbox environment; Gateway-profile sandboxed agents reach the Gateway through the sandbox's credential binding/network policy or fail explicitly, and the network policy defaults to deny except hosts the definition allows.
- The host backend is labelled honestly everywhere it appears (settings, agent reports, docs): it is filesystem/path-policy confinement on the owner's machine, not a sandbox.

## Out of Scope

- Cloud Docker Sandboxes (Docker-managed remote compute, `sbx move`, the Sandboxes API/SDK): this change covers local `sbx` on the Worker machine only, and introduces no hosted service.
- A generic container-per-agent backend: plain Docker containers are not the fallback (the owner-confirmed fallback where `sbx` is absent is today's host/filesystem execution); a future container backend would need its own change and threat analysis.
- Installing `sbx`, kits, or in-sandbox agent binaries for the owner: the Worker detects and reports, the owner (or kit publisher) provisions; detection never downloads.
- Reaching host-loopback local-AI engines from inside a sandbox (the `local-ai-engines` change serves loopback on the host; letting a microVM reach it is a separate networking decision).
- Multi-sandbox pooling/performance work beyond one sandbox per ACP session lifecycle.

## Capabilities

### New Capabilities

- None: sandbox execution is a backend of the existing ACP spawn lifecycle, owned by the `acp` capability.

### Modified Capabilities

- `acp`: agent definitions gain a signed optional sandbox backend; spawning, availability reporting, credential/env handling, and session lifecycle gain sandbox-aware behavior with explicit no-silent-downgrade semantics, while host execution remains the default and is never described as a sandbox.
- `worker-backend`: Workers report Docker Sandboxes (`sbx`) availability/version beside ACP agent reports and manage sandboxes as owned local child processes; no new listener, downlink notice, or server-side sandbox state is introduced.

## Impact

- Contracts: `packages/contracts/src/acp/contract.ts` agent definition schema and its signed statement gain the optional sandbox block (absent = host backend, backwards compatible with stored definitions); report reasons gain fixed sandbox codes.
- Worker: `packages/worker/src/acp/` process/host layer learns the `sbx exec -i` launch path and sandbox create/reuse/remove lifecycle next to today's `AcpAgentProcess` spawn, including startup cleanup of Radium-owned orphan sandboxes and bounded stderr diagnostics kept local as today.
- Server/web: agent settings gain backend selection with kit/launch/network fields shown only for the sandbox backend, availability reasons surface the missing-`sbx` case per Worker, and no server tables, jobs, or topics change.
- Verification is a fake-`sbx`-binary harness (argv/stdin/stdout recording, scripted ACP agent inside) plus the existing ACP host suites staying green; real `sbx` microVM runs are owner-hardware checks, reported as such, because CI has no Docker Sandboxes.
