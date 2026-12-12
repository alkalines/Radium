# Tasks: bounded engine output on local-AI failures

## 1. Capture (`packages/local-ai`)

- [x] 1.1 `LocalAiError` gains an optional bounded `detail`; one helper bounds (48 lines × 512 chars), strips control characters, and redacts token-shaped secrets; exported for adapters and the manager
- [x] 1.2 Shared HTTP helper returns bounded error bodies on non-OK responses; message extraction covers the usual JSON error shapes (`error.message`, `message`, `errorMessage`/`errorDescription`, nested `errorDetails`) with text fallback
- [x] 1.3 DMR adapter attaches excerpts on pull/load/unload/remove HTTP failures and on local-packaging process failures
- [x] 1.4 Ollama and Hipfire adapters attach excerpts on HTTP failures and CLI process failures (pull/remove/install paths that capture process output today)
- [x] 1.5 vLLM and custom-image adapters attach Docker CLI output on run/pull failures and the model's own container `docker logs` tail on health-check failures
- [x] 1.6 Manager records the excerpt on the operation report (including a one-line message for unexpected throws) and the host-local CLI prints it on failure

## 2. Wire and persistence (`packages/contracts`, `packages/agent-runtime`, `packages/worker`)

- [x] 2.1 Contracts: bounded detail schema and caps on the operation report, the command summary, and the finish receipt input (all optional, older Workers unaffected)
- [x] 2.2 Schema fragment gains nullable `error_detail` jsonb on `local_ai_commands`; migration generated with `db:generate`; finish stores it and the owner commands list returns it
- [x] 2.3 Worker host forwards the failed operation's excerpt into the finish receipt and the report mapping (defensively sliced like every other reported list)

## 3. Surface (`apps/web`)

- [x] 3.1 Panel error notes offer "View engine output" when an excerpt exists, opening a terminal-styled dialog (Machine text on `--muted`, fixed code named, copy button, bounded scroll area) on operation rows and model rows
- [x] 3.2 Generic-failure plain language corrected for the no-excerpt case; excerpt presence never changes the code-title mapping

## 4. Tests and verification

- [x] 4.1 `packages/local-ai`: stub HTTP error bodies (DMR/Ollama), stub Docker logs on health failure, bounds/redaction helper cases, manager report carries the excerpt beside the unchanged code
- [x] 4.2 Worker report-mapping and host finish tests carry the excerpt; contracts bounds reject oversized detail
- [x] 4.3 Web tests: pop-up offered only with an excerpt, generic text corrected; web build passes
- [x] 4.4 `openspec validate --all --strict`; package typechecks and targeted lint/format; real DMR/engine runs remain owner-hardware checks (a real Unlimited-OCR GGUF load on DMR is the acceptance probe: its failure must now be readable)
