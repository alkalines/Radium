# Proposal: Local AI engines on Workers

## Why

Radium can route to hosted providers and to any OpenAI-compatible HTTP endpoint an owner configures, but a machine's own hardware — GPU included — is invisible and unmanaged: an owner who wants to run models on their own Worker (for example an AMD/ROCm machine that Docker Model Runner cannot serve with vLLM today) has to install, pull, tune, and babysit engines by hand, outside Radium entirely. This change makes local inference engines a managed, observable part of the Worker system while keeping inference itself on the existing Gateway provider path.

## What Changes

- A new standalone machine-side package (`packages/local-ai`) manages local inference engines behind one engine interface: detection, model pull/list/inspect/load/unload/remove, start/stop/health, bounded logs, quantization-variant selection at pull time, and per-engine tuning — usable without any Radium server.
- Engine adapters in scope: Docker Model Runner (DMR) via its native management endpoints, native vLLM from its Docker image (the ROCm-capable path DMR does not officially release), Ollama, Hipfire (AMD/ROCm-native, OpenAI-compatible daemon), and operator-supplied **custom images** for model-specific servers (for example a vLLM Unlimited OCR build whose code stock vLLM does not support).
- Models carry declared **capabilities** beyond chat completions (embeddings, image generation, OCR, and future kinds such as video); only capabilities the Gateway can route today are advertised as routable models, the rest are reported and stored, never silently forced into the chat-completions shape.
- The Worker runs the package, reports observed engine/model/endpoint state to the server, and executes owner-authorized management commands (pull, load, unload, start, stop, remove, retune, relocate) delivered as signed, sealed commands mirroring the ACP command channel — never as chat tool tasks and never as unauthenticated server instructions.
- An owner can paste a Hugging Face reference (`hf.co/<owner>/<repo>` or a full URL, with revision/file/variant) and get a **preflight verdict before anything downloads**: which engine can serve that format, storage cost, estimated footprint **at the chosen context length** (trained maximum and KV-cache cost included, recomputed live), how much spills from VRAM to RAM, and whether disk and combined RAM/VRAM suffice — unknowns labelled, never false precision.
- Residency can be **automatic** per model (pinned, on-demand engine-native loading, idle TTL unload) and per engine (a resident-model budget that evicts least-recently-used idle, non-pinned models) — the LM Studio JIT/TTL/auto-evict and LocalAI LRU/watchdog patterns, applied only through mechanisms the engine safely exposes.
- The **same model on several Workers load-balances through the existing Gateway router** (strategy, weights, session affinity, cooldown/failover unchanged), preferring Workers reporting the model loaded within an equal tier — no second balancer, and no precise KV-cache routing (llm-d-style) in this change.
- Each engine's **model store root** is detected and reported (DMR-managed storage, Ollama's models dir, the HF cache / bind-mounted weights dir for vLLM and custom images, Hipfire's models dir); the owner can set a root per engine for future pulls, and moving existing models is an explicit relocate command (stop, move, verify, roll back) — or an honest "unsupported" where the engine owns its store.
- Weights already on the machine are **indexed by content digest and imported, never re-downloaded**: a GGUF already in Ollama's blob store can be packaged into DMR locally, and a safetensors directory can be bind-mounted into vLLM — with added bytes per engine reported honestly (zero where the engine accepts a link/mount, a real copy where the engine owns its store, such as DMR's OCI content store).
- An owner can turn a reported local model into a Gateway provider through the existing OpenAI-compatible provider path, with explicit zero pricing; nothing is auto-registered and the Worker opens no new inbound inference listener.
- Engine endpoints default to loopback on the Worker host; a non-loopback bind is an explicit owner opt-in because local engine APIs are commonly unauthenticated.

## Out of Scope

- Worker-mediated inference (the server dispatching prompts to a Worker that calls its loopback engine and streams results back): a named follow-up if a remote server must reach a machine-local model; this change requires the engine endpoint to be reachable from the Gateway as today for any configured provider.
- New Gateway inference surfaces for embeddings, images, video, or OCR: models declaring those capabilities are catalogued and reported, but routing them is a later Gateway change.
- Installing engines or Docker itself, GPU driver/ROCm installation, and model downloads on machines where the owner has not already chosen to run the engine.
- Machine metrics (CPU/GPU/RAM/disk monitoring) — that is the sibling `worker-machine-metrics` change in this PR; this change consumes only engine-reported state.
- Docker Sandboxes for ACP agents — that is the sibling `docker-sandbox-acp` change in this PR.
- A standalone inference server or product surface (its own HTTP API, chat UI, agents/files/team features, curated model gallery, or backend engine implementations) — that is LocalAI/LM Studio territory; this package manages external engines the owner already runs and reports them to the Gateway, and owns no inference endpoint. A LocalAI or LM Studio server on a Worker can still be registered as a Gateway provider like any endpoint.

## Capabilities

### New Capabilities

- `local-ai`: managed local inference engines on Worker machines — engine detection and lifecycle, model catalogue with declared capabilities, owner-authorized management commands, user-owned tuning profiles, custom engine images, and the boundary between reported local state and Gateway provider registration.

### Modified Capabilities

- `gateway`: a local engine's reported OpenAI-compatible endpoint can be registered by the owner as an ordinary provider whose models carry explicit zero pricing, under the one routable-set definition.
- `worker-backend`: Workers report local-AI observed state and execute signed local-AI management commands through a new `local-ai` downlink notice, distinct from sealed chat tasks.

## Impact

- New package `packages/local-ai` (machine-side only; imports no server, platform, or contracts code), integrated by `packages/worker/src/local-ai/`; contracts in `packages/contracts/src/local-ai/` plus a `local-ai` worker notice.
- Server side in `packages/agent-runtime/src/workers/` (owner procedures, signed command queue mirroring `acp/commands.ts`, worker report procedure) with new tables in a domain schema fragment; Gateway needs at most a local-provider convenience in its existing provider creation path (`packages/gateway/src/gateway/`), no new model router.
- Long-running operations (model pulls) are asynchronous commands with reported progress/state, never synchronous request/response calls; no changes to sealed chat task envelopes, receipts, or the ACP frame log.
- Verification is fake-engine/fake-Docker based locally (the package's adapters against stub HTTP servers and a stub Docker CLI); real GPU/ROCm/DMR runs are owner-hardware checks, reported as such, never claimed from unit tests.
