# Proposal: bounded engine output on local-AI failures

## Why

Local-AI operations on a Worker fail today with a fixed code and nothing else: the adapters discard the engine's own output at every layer — HTTP error bodies are dropped before mapping to a code (`fetchJson` returns `value: null` on non-OK), Docker health failures never read the exited container's logs even though the adapters already expose a bounded `tailLog`, owned `ollama serve` children spawn with discarded stdio, and the manager, the Worker report, the command receipt, and the web surface carry the code only. The owner therefore cannot tell an unsupported model architecture from a missing multimodal projector file from an out-of-memory kill, and the surface can only say the generic failure "stays on that machine". This was a deliberate earlier choice ("engine output stays on the machine", local-ai-engines design), taken before live owner testing showed it makes real model bring-up undebuggable from Radium; the sibling change's own spec already expects an owner to be able to inspect an exited container's logs within seconds, which the current plumbing makes impossible.

## What Changes

- Engine output captured at the failure site on the Worker — the HTTP error body for the loopback engine APIs (Docker Model Runner, Ollama, Hipfire), the Docker CLI's stdout/stderr and the exited container's `docker logs` tail for the Docker-backed engines (vLLM, custom images, DMR local packaging) — is attached to the operation's failure as a bounded, redacted excerpt, beside the unchanged fixed error code.
- The excerpt travels the same two existing bounded channels as the failure itself: the Worker's operation report (latest-state JSONB, no new table) and the command's terminal receipt (one new nullable column on `local_ai_commands`, pruned with the existing 24h command retention). It is visible only through the existing owner-only local-AI procedures; members never read it.
- Bounds are enforced at capture and again at the wire: at most 48 lines of at most 512 characters, control characters stripped, and token-shaped secrets (Hugging Face tokens, bearer credentials, `token=`/`password=` assignments) redacted on the Worker before anything leaves the machine. Constructed argv, environment values, sudo passwords, prompts, and completions are never captured — only what the engine itself printed.
- The owner surface shows a "View engine output" affordance on a failed operation or model row when an excerpt exists, opening a terminal-styled pop-up (Machine text on the `--muted` terminal surface) with the excerpt and a copy button; when no excerpt was captured, the existing plain-language generic text now honestly says no engine output was captured instead of implying it was withheld.
- The host-local CLI prints the same excerpt on failure, so the on-host debugging path (`bun run cli …`) is no longer blind either.

## Out of Scope

- Making Docker Model Runner serve Unlimited-OCR's GGUF: whether DMR's bundled llama.cpp knows the `deepseek2-ocr` architecture, and packaging the separate mmproj projector file through DMR (`docker model package --mmproj`), are engine facts this change only makes visible. The supported Radium path for Unlimited-OCR stays the built-in vLLM preset on its dedicated image.
- Streaming or live-following engine logs, a general log viewer, and log history beyond the failing operation's excerpt: the excerpt is a failure snapshot, not a log store.
- Owned-daemon output capture (an owned `ollama serve` or Hipfire daemon child Radium spawned): those children keep discarded stdio in this change; their HTTP surfaces still contribute error bodies when they answer.
- Resolution/preflight failures (Hugging Face hub errors during reference resolution): they keep their fixed codes and plain-language text; only tracked mutating operations carry excerpts.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `local-ai`: a failed operation SHALL carry a bounded, redacted engine-output excerpt beside its fixed code, through the Worker report and the command receipt to an owner-only terminal pop-up. This supersedes the sibling change's generic-failure wording ("engine output stays on the machine") wherever an excerpt was captured.

## Impact

- `packages/local-ai`: `LocalAiError` gains an optional bounded detail; the shared HTTP helper returns error bodies; DMR/Ollama/Hipfire attach HTTP excerpts, vLLM/custom attach Docker CLI output and container logs, DMR local packaging attaches its already-captured process output; the manager records the excerpt on the operation report; the CLI prints it.
- `packages/contracts/src/local-ai/`: bounded detail schema (line/character caps) on the operation report, the command summary, and the finish receipt input.
- `packages/agent-runtime/src/workers/` + schema fragment: one nullable `error_detail` jsonb column, stored by the finish procedure and read back by the owner commands list; migration generated with `db:generate`.
- `packages/worker/src/local-ai/`: the host forwards the excerpt from the failed operation into both the report mapping and the finish receipt.
- `apps/web`: the local-AI panel's error note gains the output pop-up when an excerpt exists; the generic-failure text is corrected for the no-excerpt case.
- Verification is stub-engine based (stub HTTP bodies, stub Docker logs); a real DMR/Unlimited-OCR run remains an owner-hardware check, now diagnosable from the surface.
