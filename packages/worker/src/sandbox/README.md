# sandbox

The Worker's Docker Sandboxes (`sbx`) boundary: one module owns every `sbx` invocation for both backends — sandbox-backend ACP sessions (per-session sandboxes over `sbx exec -i` stdio) and the native harness's per-(chat, directory) sandboxes for file writes and Bash. Host execution stays the default everywhere; a sandbox-required call never falls back to the host, it fails with a fixed reason. Detection only ever probes — it never installs, updates or signs in.

## Start here

- **Entry:** `manager.ts` (`SandboxManager` — version probe cached per report cycle, deterministic `radium-<workerHash8>-<kind>-<hash24>` naming, lazy create/reuse/remove, per-sandbox `sbx policy allow network`, orphan sweep over `sbx ls -q`, `runExecCapture` for one-shot helpers and `execStdio` for long-lived ACP stdio). This module is the only place that spawns `sbx`; ACP and native code call it.
- **Native executors:** `native.ts` (`SandboxEditExecutor` over a `WorkerDirectoryEdits` whose writes delegate through `createSandboxWriteApplier`, and the stateless per-call `SandboxBashExecutor`), wired in `../cli/start.ts` and selected by sealed-task target in `../tasks.ts`.
- **Verified CLI surface:** `sbx create --name <n> <kit> <host-path> [<host-path>:/home/agent/workspace]` (primary at its real path plus an additional mount at the canonical guest workspace; sbx rejects remapping the primary itself), `sbx exec -i [-w dir] [-e K=V]… <name> <argv…>` (exit 125 sandbox missing, 127 command missing, `-e` needs ≥ 0.39.0), `sbx policy allow network --sandbox <n> "h1,h2"`, `sbx ls -q`, `sbx rm --force <n>`, `sbx version`. `-t` is never passed (ACP is a plain stdio stream).

## How it behaves

- Naming is scoped by a hash of the Worker id (falling back to hostname + state directory before enrollment identity is known), so a second Worker on the same host never sweeps the first's sandboxes. Startup sweeps remove only this Worker's unbound `radium-…` names and leave foreign sandboxes untouched.
- The sandbox environment is minimal-guest-env plus explicit `-e` definition entries only. Host env is never inherited wholesale into the guest, `RADIUM_*` keys are dropped, and the Worker Gateway key is never placed in a sandbox; Gateway-profile sandbox sessions require a declared credential binding and still receive no Gateway env expansion.
- Native kits/network come from `RADIUM_WORKER_SANDBOX_KIT` (default built-in `shell`; explicitly empty means unconfigured) and `RADIUM_WORKER_SANDBOX_NETWORK` (comma-separated allowlist, deny-by-default when unset).
- Native sandboxes are keyed by the sealed-task session id, created lazily on first sandbox-target mutation/Bash, marked dirty on Bash timeout (removed and recreated on next use), removed when the chat flips back to the host target, and swept after 10 idle minutes by the manager's periodic cron (`startIdleSweep`, every 60s by default — executor activity/close also sweep). The cron additionally retries owned leftovers the startup sweep already adjudicated (`markStartupSweepComplete`); it never touches ACP session sandboxes tracked in `meta`.

## Allowed upstream imports

- **Allowed:** `contracts/acp/contract` (forbidden-env policy), `contracts/worker/*` (fixed reasons/capability), Node stdlib. `native.ts` additionally imports the edit/bash executor seams (`../edit/*`, `../bash/service.ts` helpers). No server, gateway or chatroom code executes here; privileged work stays in this Worker process as owned `sbx` children.

## Spec

- [Docker Sandboxes change](../../../../openspec/changes/docker-sandbox-acp/design.md) and the [worker-backend delta](../../../../openspec/changes/docker-sandbox-acp/specs/worker-backend/spec.md).

## Tests

- **Primary:** `manager.test.ts` (argv/lifecycle against the fake `sbx` in `fake-sbx.ts`: create/exec without `-t`, policy, naming, orphan sweep leaving foreign sandboxes, probe version/cache), plus the sandbox cases in `../acp/process.test.ts`, `../acp/host.test.ts`, `../tasks.sealed.test.ts` and `native.test.ts`. Real microVM runs are owner-hardware checks; CI fakes prove argv and lifecycle only.

## Start here, not there

- Start in `manager.ts` for anything that spawns `sbx`; do not add a second `sbx` caller in `../acp/` or `../bash/` — go through `SandboxManager` so naming, policy and reason mapping stay singular.
