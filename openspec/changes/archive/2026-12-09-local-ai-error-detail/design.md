# Design: bounded engine output on local-AI failures

## Context

The failure code path is fully built and deliberately text-free: adapters throw `LocalAiError` carrying only a fixed code (`packages/local-ai/src/errors.ts`: "never free-text engine errors"), the manager's `track()` records `errorCode` on the operation report, the Worker host finishes the command with the code only, the server stores the code in a checked-enum column, and the web maps the code to plain language that says the engine's output stays on the machine. The raw material for better failures already exists at several capture sites and is discarded: `fetchJson` reads only successful bodies, Docker results carry `stdout`/`stderr` that `dockerFailureCode` pattern-matches and drops, DMR local packaging already appends process output to its bounded `logLines`, and the vLLM/custom adapters already implement `tailLog` via `docker logs` — none of it reaches a caller.

## Decision: attach a bounded excerpt to the existing error, keep the code

`LocalAiError` gains an optional `detail: string[]` (already bounded and redacted at capture). Codes, their DB check constraint, and every existing mapping stay byte-identical; the excerpt is additive data beside the code on the two channels that already carry failures — the operation report and the command finish receipt. Rejected: new error codes per engine message (unbounded taxonomy, and the DB enum would churn) and free-text `message` replacement (breaks the fixed-code contract other surfaces rely on).

Capture sites, engine by engine:

- **Loopback HTTP engines (DMR, Ollama, Hipfire):** `fetchJson` reads the error body (bounded read) and returns it beside the status; adapters extract the message from the usual JSON shapes (`error.message`/`error`, `message`, `errorMessage`/`errorDescription`) or fall back to the trimmed text lines, and attach it when they throw. This is the DMR load path: DMR's HTTP error for an unloadable model (unknown architecture, missing projector, OOM) exists today and is thrown away.
- **Docker-backed engines (vLLM, custom-image):** a failed `docker run`/`docker pull` attaches stdout+stderr tail; a health-check failure attaches the container's `docker logs` tail (the adapters' existing bounded log read, addressed to the model's own container). This closes the sibling spec's "inspect the exited container's logs within seconds" scenario, which is currently unimplemented at the surface.
- **DMR local packaging:** the `docker model package` stdout/stderr already captured into `logLines` is attached instead of only retained locally.
- **Unexpected throws** (spawn failures and the like, converted to `LOCAL_AI_FAILED` by the manager): the error's message, one bounded line, is attached so "spawn docker ENOENT" stops reading as a generic engine failure.

## Bounds and redaction

One helper owns the shape: `boundedErrorDetail(lines)` in `packages/local-ai/src/errors.ts` keeps the last 48 lines, truncates each to 512 characters, strips control characters other than tab, drops empty lines, and redacts token-shaped secrets (`hf_…`, bearer tokens, `token=`/`password=`/`secret=` assignments). The contracts schema repeats the same caps (`LOCAL_AI_MAX_ERROR_DETAIL_LINES = 48`, line length 512) on the operation report, command summary, and finish input, so a non-conforming Worker cannot widen the pipe; the Worker report builder additionally slices defensively like every other list it maps. Only engine-printed text is captured — never constructed argv (which for custom images can contain env values), never stdin (sudo passwords travel on stdin), never prompts or completions (no inference request is involved in these operations).

Visibility does not change: reports and command lists are owner-only procedures today, and the excerpt inherits that. The privacy trade is stated plainly: engine output can contain absolute host paths and model references, which is exactly what an owner debugging their own machine needs, and it reaches only the workspace owner who already controls that Worker.

## Persistence

The operation report carries the excerpt while the Worker lives (manager keeps the last 64 finished operations, pruned as today), stored inside the existing latest-state report JSONB — no migration for the live surface. Durability across a Worker restart comes from the finish receipt: one nullable `error_detail` jsonb column on `local_ai_commands`, written by the existing finish procedure and read back by the owner commands list, pruned by the existing 24h finished-command retention. The web panel reads the live report first (the surface an owner is looking at when something fails) and the command summaries carry the same field shape for the durable record.

## Surface

The panel's `ErrorNote` gains an optional `detail` and, when present, a "View engine output" button beside the existing install affordance; it opens a Dialog whose body is the excerpt as Machine text (`font-mono text-[13px]`) on the `--muted` terminal surface token, pre-wrapped with horizontal scroll, bounded height, and a Copy button using the existing clipboard pattern. No new motion: the dialog appears instantly like other harness dialogs. When no excerpt exists the button is absent and the generic-failure text changes from "the engine's own output stays on that machine and Radium never receives it" to the honest "no engine output was captured for this failure" — the mechanism now exists, and Worker builds predating it simply produce no excerpt.

## Compatibility and preserved behavior

Older Workers report no detail field; every schema addition is optional, so mixed versions parse unchanged. The fixed codes and their plain-language mapping are untouched (one sentence of the generic code's detail text changes). Existing adapter tests asserting bare codes keep passing because `LocalAiError.message` remains the code; new tests assert the excerpt beside it. No inference path, routing, sealed payload, or capability reporting changes.

## Verification

Stub-level: a stub DMR/Ollama HTTP 500 with an engine message asserts the excerpt and code; stub Docker `logs` output on a health failure asserts the container tail; bounds and redaction unit tests at the helper; manager/report mapping tests; web tests for the pop-up's presence/absence and the corrected generic text. A real DMR load of an Unlimited-OCR GGUF remains an owner-hardware check — this change makes its failure readable, it does not promise the model loads.
