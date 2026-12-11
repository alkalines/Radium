# Tasks

## 1. Pull-dialog format support (web pure helpers)

- [x] 1.1 Add tri-state backend-support helpers to `apps/web/src/components/chatroom/local-ai-preflight.ts` (serves / provably cannot serve / unknown from reported `formats`, serving-backend names for a format, format-aware default backend, chosen-backend incompatibility text including Hipfire's registry-only wording) and drop `unsupported_format` from `preflightNeedsPullAnyway`; verify with new unit tests in `local-ai-preflight.test.ts` covering GGUF→DMR/Ollama serving and Hipfire/vLLM not serving, unknown format and unreported formats claiming nothing, the format-aware default, and Pull-anyway no longer covering `unsupported_format`.

## 2. Pull pop-up wiring (web dialog)

- [x] 2.1 Wire the helpers into `local-ai-pull-dialog.tsx`: variant rows name serving backends, backend choices carry support suffixes, a proven-incompatible pairing blocks Continue from Configure and the Pull action with the reason named (including a Review cross-check against each selected Worker's `servingEngines`), and the default backend uses the format-aware preference; verify with `bun run --cwd apps/web vite:build` and the `local-ai-preflight` tests plus a manual read of the dialog states (GGUF+Hipfire blocked, unknown-format tag unblocked).

## 3. Worker presence return announcement (server)

- [x] 3.1 Make `reportPresence` in `packages/agent-runtime/src/workers/presence.ts` report whether the presence key was absent before its write, and have `worker.reportPresence` in `packages/agent-runtime/src/workers/router.ts` invalidate `["workers", "list"]` for the workspace owner on that transition only (best-effort: an announcement failure never fails the heartbeat); verify with an integration test in `packages/server/src/workers/workers.test.ts` asserting the owner's invalidation feed gains a `workers.list` entry on the first report after the key expired and none on a steady-state second report.

## 4. Worker-list heartbeat poll (web)

- [x] 4.1 Add `refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS` to every `workers.list` query in `apps/web/src` (Local AI panel, session context/screen, Home, worker management, ACP panel, project dialog, gateway activity/keys panels); verify by grep that no `workers.list.queryOptions` call lacks the interval and with `bun run --cwd apps/web vite:build`.

## 5. Verification

- [x] 5.1 Run the focused suites (`bun run --cwd apps/web test` for the preflight helpers, `bun run --cwd packages/server test src/workers/workers.test.ts` for presence — the latter against the compose dev services) and state plainly if the Postgres/Valkey-backed run was blocked on the user-run `bun run dev:services` command.
- [x] 5.2 Run root lint and format checks on the touched paths (`bun run lint <paths>`, `bun run format:check <paths>`) and `openspec validate --all --strict`; fix every finding the change introduced.

## Workflow follow-up

- Archive the change (`openspec archive`) once the implementation is reviewed, merging the delta specs into `openspec/specs/local-ai/spec.md` and `openspec/specs/worker-backend/spec.md`.
