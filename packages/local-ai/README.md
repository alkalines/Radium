# local-ai

Standalone machine-side management of local inference engines: detection, model
pull/list/inspect/load/unload/remove, start/stop/health, reference resolution and preflight,
store roots, digest-indexed local import, and residency reconciliation — behind one harmonized
adapter interface (`src/types.ts`). Usable without any Radium server (`bun run cli detect`).

It implements no engine and serves no inference itself: it adopts external engines on the
machine — Docker Model Runner, native vLLM via Docker, Ollama, Hipfire, and operator custom
images (including the built-in code presets in `src/presets.ts`, currently Unlimited-OCR) —
and reports through the Worker integration in `packages/worker/src/local-ai/`. The wire
schemas live in `packages/contracts/src/local-ai/`; this package deliberately imports no
server, platform, contracts, or gateway code, only platform-neutral inputs (filesystem paths,
fetch, child processes) injected via `LocalAiDeps`. The host-local CLI (`bun run cli …`) drives
the same manager operations — status (one fresh snapshot), detect, models, presets, install,
uninstall, resolve, preflight, pull, start, stop, remove — with bounded JSON output, so an operator or agent already on the machine
can run a preset end to end without a server; it never prompts for sudo (privileged install
steps fail `LOCAL_AI_SUDO_REQUIRED` and print instructions instead).

## Exports

- `.` (`src/index.ts`) — `createEngineAdapters(deps)` plus the harmonized types and fixed-code
  `LocalAiError`. Adapter factories live in `src/engines/` (`dmr.ts`, `vllm.ts`, `ollama.ts`,
  `hipfire.ts`, `custom.ts`, shared `docker.ts`).

## Boundaries

- Detection never installs anything, and one unavailable engine never affects the others.
  Installation is an explicit `install` operation only: unprivileged steps (user-space Ollama,
  `docker pull`) run directly, privileged steps run solely through the injected
  `runPrivileged` seam (the Worker host feeds the owner's password on stdin — see the Worker
  integration), and steps with no safe automation (Docker Model Runner's host audience,
  Hipfire's installer) fail `LOCAL_AI_UNSUPPORTED` with owner instructions named in the UI.
- Adding a model-specific recipe is one entry in `src/presets.ts` (image, argv template with
  `{model}`/`{context}`, GPU flags, health, capabilities, estimate evidence) plus a test that
  renders its launch; machine-local declarations override presets by id.
- Uninstall deletes an install (runtime image or user-space binary), never model weights — with
  one exception: a built-in preset's uninstall also deletes the weights it downloaded into the
  shared HF cache the custom adapter mounts, alongside its container and image, so the preset
  leaves the catalogue until pulled again.
- Engine endpoints default to loopback; a non-loopback bind needs an explicit profile opt-in.
- Operations an engine cannot do natively report `LOCAL_AI_UNSUPPORTED` instead of faking state.
- Real GPU/ROCm/DMR runs are owner-hardware checks; unit suites use stub HTTP servers and a stub
  Docker binary only.

## Checks

```sh
bun run --cwd packages/local-ai test
bun run --cwd packages/local-ai typecheck
```
