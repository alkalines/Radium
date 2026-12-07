# local-ai

Standalone machine-side management of local inference engines: detection, model
pull/list/inspect/load/unload/remove, start/stop/health, reference resolution and preflight,
store roots, digest-indexed local import, and residency reconciliation — behind one harmonized
adapter interface (`src/types.ts`). Usable without any Radium server (`bun run cli detect`).

It implements no engine and serves no inference itself: it adopts external engines the owner
already runs — Docker Model Runner, native vLLM via Docker, Ollama, Hipfire, and operator
custom images — and reports through the Worker integration in `packages/worker/src/local-ai/`.
The wire schemas live in `packages/contracts/src/local-ai/`; this package deliberately imports
no server, platform, contracts, or gateway code, only platform-neutral inputs (filesystem paths,
fetch, child processes) injected via `LocalAiDeps`.

## Exports

- `.` (`src/index.ts`) — `createEngineAdapters(deps)` plus the harmonized types and fixed-code
  `LocalAiError`. Adapter factories live in `src/engines/` (`dmr.ts`, `vllm.ts`, `ollama.ts`,
  `hipfire.ts`, `custom.ts`, shared `docker.ts`).

## Boundaries

- Detection never installs an engine, Docker, GPU drivers, or a runtime, and one unavailable
  engine never affects the others.
- Engine endpoints default to loopback; a non-loopback bind needs an explicit profile opt-in.
- Operations an engine cannot do natively report `LOCAL_AI_UNSUPPORTED` instead of faking state.
- Real GPU/ROCm/DMR runs are owner-hardware checks; unit suites use stub HTTP servers and a stub
  Docker binary only.

## Checks

```sh
bun run --cwd packages/local-ai test
bun run --cwd packages/local-ai typecheck
```
