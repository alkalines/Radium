# Local AI — Delta

## Purpose

Managed local inference engines on Worker machines: the standalone engine package, its adapters, the model catalogue with declared capabilities, owner tuning, and the signed command channel between workspace owner and Worker.

## ADDED Requirements

### Requirement: Engines are detected and reported, never installed implicitly

The Worker SHALL report each supported local engine (Docker Model Runner, native vLLM via Docker, Ollama, Hipfire, custom images) as available with its version, or unavailable with a fixed reason code, based only on what is already present on the machine. Detection, reporting, and management commands MUST NOT install an engine, Docker, GPU drivers, or a runtime the owner has not chosen, and one unavailable engine MUST NOT affect the reported state of the others.

#### Scenario: Engine missing on the machine

- **WHEN** a Worker has no Ollama binary and no reachable Ollama service
- **THEN** the reported state names Ollama unavailable with a reason, and the other detected engines still report normally

#### Scenario: Detection installs nothing

- **WHEN** state reporting runs on a machine with no local engines at all
- **THEN** no engine, image, or model is downloaded and the report simply shows every engine unavailable

### Requirement: Model lifecycle runs through one engine interface

Each adapter SHALL support the same lifecycle — list, pull/create, inspect, load, unload, remove, start, stop, health — against its engine's own management surface, reporting an operation the engine cannot do natively as unsupported instead of faking it. Engine failures SHALL surface as bounded fixed-code errors, and a failed pull or remove MUST NOT stop or corrupt models already running.

#### Scenario: DMR model pull goes through its native endpoints

- **WHEN** the owner queues a pull of a model on a Worker whose DMR adapter is available
- **THEN** the Worker creates the model through DMR's native management endpoint and reports the model once DMR lists it, without the server speaking to DMR

#### Scenario: Failed pull leaves running models alone

- **WHEN** a model pull fails part-way (registry unreachable, disk full)
- **THEN** the command reports the failure, any partially pulled model is shown as failed or absent rather than runnable, and models that were running keep serving

#### Scenario: Unload frees the model without deleting it

- **WHEN** the owner unloads a loaded model on an engine with a native unload, or stops its serving process where none exists
- **THEN** the model leaves memory/VRAM, stays in the catalogue with its on-disk size, and can be loaded again without re-download

#### Scenario: Unsupported operation is reported, not faked

- **WHEN** an engine has no native unload distinct from stopping it
- **THEN** the report names unload unsupported for that engine rather than claiming a state the engine never reached

### Requirement: Models declare capabilities; only routed kinds become Gateway models

Every managed model SHALL declare the capability kinds it can serve (chat completions, embeddings, image generation, OCR, and extensible future kinds such as video), and the declared set SHALL come from the engine's own metadata or, for custom images, from the operator's declaration. A capability the Gateway cannot route today SHALL be reported and stored as such and MUST NOT be advertised as a chat model, coerced into the chat-completions shape, or offered for selection as one.

#### Scenario: OCR-only custom model is not a chat model

- **WHEN** a custom image declares an OCR capability and no chat capability
- **THEN** the model appears in the local catalogue as OCR-only and does not appear among chat-completion models or Gateway chat providers

#### Scenario: Undeclared capability is not invented

- **WHEN** an engine lists a model without capability metadata and no operator declaration covers it
- **THEN** the model is reported with unknown capabilities and is not routable until a capability is declared

### Requirement: Management commands are owner-authorized, sealed, and single-claim

Local-AI management commands (pull, load, unload, remove, start, stop, retune, configure, relocate) SHALL be owner-created signed and sealed payloads the Worker verifies against the paired owner before acting, claimed atomically exactly once and never replayable. Unsigned or stale commands SHALL be refused.

#### Scenario: Member cannot queue a pull

- **WHEN** a workspace member (not the owner) tries to queue a model pull on a Worker
- **THEN** the request is refused and no command is stored

#### Scenario: Forged command refused by the Worker

- **WHEN** a command payload reaches a Worker without a valid owner signature over its exact contents
- **THEN** the Worker takes no engine action and reports the command refused

#### Scenario: Claimed command cannot run twice

- **WHEN** a Worker retries delivery of an already-claimed command after a restart
- **THEN** the sealed payload is not presented again and the action is not repeated

### Requirement: Long-running operations report state instead of blocking

Pulls and engine starts SHALL run as asynchronous commands whose progress is observable through the Worker's reported state (pending, running, succeeded, failed with a fixed code), so no management request blocks on a multi-gigabyte download. A Worker restart during an operation SHALL leave the last reported state honest — the operation is reported failed or unknown, never silently resumed or re-executed, mirroring claimed-task semantics.

#### Scenario: Pull progress is visible without holding a request open

- **WHEN** a large model pull runs for several minutes
- **THEN** the owner's view shows the pull running from reported state, and each management request returns immediately after queueing

#### Scenario: Restart mid-pull does not re-execute

- **WHEN** a Worker restarts while a pull it claimed is still running
- **THEN** the pull is not automatically restarted after the restart and its state is reported as failed/unknown until the owner re-queues it

### Requirement: Tuning is user-owned, validated, and visible when effective

Each engine/model SHALL accept a tuning profile validated against that engine's schema before it is stored, applied on the next engine (re)start, and reported back as effective values. Out-of-schema values SHALL be refused, and drift from the desired profile SHALL be visible in reported state.

#### Scenario: Invalid tuning refused with the field named

- **WHEN** the owner saves a context length or device selection the engine schema does not allow
- **THEN** the save is refused naming the offending field and the running engine keeps its previous profile

#### Scenario: Loopback is the default bind

- **WHEN** an engine serves a model under a default tuning profile
- **THEN** its endpoint binds to loopback on the Worker host only, and a non-loopback bind appears in reported state only after an explicit owner opt-in

### Requirement: Custom images declare their own contract

An operator MAY register a custom engine image by declaring on the machine its image, launch command, endpoint, health probe, and capability kinds. It SHALL be managed like any engine but MUST NOT be required to speak the OpenAI chat-completions API, and its secret values MUST NEVER reach the server.

#### Scenario: Model-specific image runs without stock vLLM semantics

- **WHEN** the owner queues a start for a custom Unlimited-OCR-style image whose endpoint is not chat completions
- **THEN** the Worker launches the declared command, health-checks the declared endpoint, and reports the model under its declared OCR capability

#### Scenario: Custom image secrets stay on the machine

- **WHEN** a custom image declaration names secret environment variables
- **THEN** the values are read from the machine's own configuration, and no secret value appears in any report or server record

### Requirement: Quantization variant is a pull-time choice with visible trade-offs

Where a model source offers quantization variants (GGUF quants, AWQ/GPTQ/FP8 builds, engine-native formats such as Hipfire's), the owner SHALL choose the variant at pull time — engine-native tag, repository, or file — and the chosen variant's download size and memory estimate SHALL be shown before the pull starts. The package MUST NOT claim to requantize a model in place; changing variant means pulling the other variant, and both MAY coexist until the owner removes one.

#### Scenario: Smaller quant trades quality for fit

- **WHEN** the owner picks a 4-bit variant instead of the full-precision build for the same model
- **THEN** the preflight shows the smaller download and memory estimate for that variant, and the pull fetches only the chosen variant

#### Scenario: No silent variant substitution

- **WHEN** the chosen variant is not published for a model source
- **THEN** the pull is refused naming the missing variant instead of downloading a different precision by default

### Requirement: Hugging Face references resolve before anything downloads

The owner SHALL be able to paste a Hugging Face reference (`hf.co/<owner>/<repo>`, full `huggingface.co/...` URL, optionally with revision or a specific file) and have the Worker resolve it — repository, revision, candidate files/variants with sizes, format and architecture evidence, gated/private status — without downloading model weights. Any Hugging Face token SHALL be read from machine-local configuration only and MUST NEVER be sent to or stored by the server.

#### Scenario: Short link resolves to a candidate

- **WHEN** the owner pastes `hf.co/<owner>/<repo>` for a public model
- **THEN** resolution reports the full repository, revision, and its downloadable files or variants with sizes, before any pull is queued

#### Scenario: Gated model asks for machine-local auth

- **WHEN** the referenced repository is gated or private
- **THEN** resolution says so and names the machine-local credential it needs, without prompting the server to store a token

### Requirement: Preflight gives an engine, storage, and memory-fit verdict

Before a pull, the Worker SHALL produce an advisory verdict from the resolved reference, the detected engines, the target store root's free space, and the machine's RAM/VRAM: which detected (or installable) engine can serve the format, download/storage cost, estimated memory footprint, how much would spill from VRAM to system RAM, and whether storage and combined memory suffice. Unknowns SHALL be labelled unknown with the evidence used, never presented as precise guarantees.

#### Scenario: Too big for VRAM, spills to RAM, still not enough

- **WHEN** a reference needs ~113 GB of storage and a footprint larger than total VRAM, and VRAM plus free RAM cannot cover the spill
- **THEN** the verdict states the serving engine class it needs, the storage cost, the VRAM overflow that would spill to RAM, and that combined memory is insufficient — before any byte downloads

#### Scenario: Wrong engine for the format

- **WHEN** a resolved repository's format/architecture can be served by the Docker vLLM path but by no other detected engine
- **THEN** the verdict names that path (and any engine it would require installing) instead of offering a pull on an engine that cannot run it

#### Scenario: Estimate is labelled as an estimate

- **WHEN** a repository exposes no config to size KV cache or runtime overhead from
- **THEN** the verdict shows the weights-based lower bound marked unknown-range, rather than a single precise-looking number

### Requirement: Model store locations are detected, owner-set, and relocated explicitly

Each engine SHALL report its effective model store root and bytes used. The owner MAY set a per-engine root for future pulls, validated before use. Existing models SHALL NOT move implicitly: relocation is a signed asynchronous command (stop, move, verify via the engine, roll back on failure) or an honest unsupported where Radium cannot relocate the store.

#### Scenario: Pull lands in the chosen root

- **WHEN** the owner sets a model's engine store root to a large data disk and queues a pull
- **THEN** the download grows under that root, and reported state shows the model there with its size

#### Scenario: Relocation failure leaves the old copy serving

- **WHEN** a relocation fails verification in the new root
- **THEN** the command reports the failure, the old root's copy is restored as the serving store, and no model is listed from both roots as live

#### Scenario: Immutable engine store is explained

- **WHEN** the owner asks to relocate models whose store the engine fully manages
- **THEN** relocation reports unsupported with the reason, and future engine-native configuration outside Radium is named as the path

#### Scenario: Incomplete downloads are not runnable models

- **WHEN** a pull is interrupted mid-download
- **THEN** partial bytes stay in a staging/incomplete area under the store root, are never listed as a runnable model, and a retry resumes or restarts per the engine's own mechanism

### Requirement: Identical weights are imported locally, never re-downloaded

The package SHALL index local weights by content digest (per file, or per file-set for repository directories) across the engine stores it can read. When a pull's chosen variant digest already exists on the machine under another engine, the pull SHALL import from that local copy instead of downloading, and preflight SHALL state the import source and the added bytes at the target engine. Same name with a different digest SHALL NOT be treated as the same weights.

#### Scenario: Ollama's GGUF feeds DMR without a download

- **WHEN** the owner pulls into DMR a GGUF variant already present in the Ollama store with an identical digest
- **THEN** the Worker packages that local file into DMR, downloads zero bytes, and reports the bytes DMR's own store actually added

#### Scenario: Same name, different bytes, no sharing

- **WHEN** two sources share a model name but their variant digests differ
- **THEN** no import is offered and each pull fetches its own bytes

#### Scenario: Deleting one engine's copy keeps shared weights

- **WHEN** the owner removes a model from one engine while the same digest serves another engine on this machine
- **THEN** only that engine's reference is dropped and the shared bytes remain until the last reference is removed through Radium

#### Scenario: Cross-filesystem import counts its copy

- **WHEN** the existing copy and the target engine's store root are on different filesystems where linking is impossible
- **THEN** preflight counts the full imported copy against the target root's free space before queueing, instead of claiming zero added bytes

### Requirement: Context length is sized against the model's limit and the estimate

The resolved reference SHALL expose the model's trained maximum context when its metadata provides one, and preflight SHALL size the footprint at the owner's chosen context length — recomputed live as the choice changes, including the KV-cache term and its dtype where the engine exposes them. Choices beyond the trained maximum SHALL be labelled experimental (rope scaling), never a silent default, and the effective served context SHALL be the profile value, reported back after load.

#### Scenario: Bigger context breaks the fit

- **WHEN** the owner raises context from 8k to 128k in preflight and the KV term pushes the footprint past VRAM into RAM the machine lacks
- **THEN** the verdict flips to insufficient at that context before any pull or load, while the 8k verdict stays fits

#### Scenario: Beyond trained maximum is explicit

- **WHEN** the owner chooses a context above the model's trained maximum from its metadata
- **THEN** the choice is accepted only as a labelled experimental extension, and the warning travels with the profile

### Requirement: Residency can be automatic without evicting what matters

Owners SHALL be able to set per-model residency (pinned manual, on-demand engine-native loading, idle TTL unload) and a per-engine resident budget evicting least-recently-used idle non-pinned models. Automatic actions SHALL use engine-native mechanisms where they exist, never evict pinned/serving models, and report why where no safe mechanism exists.

#### Scenario: Idle model unloads itself

- **WHEN** a model with a 10-minute idle TTL has served nothing for 10 minutes on an engine with native idle unload
- **THEN** it leaves memory/VRAM, its catalogue entry remains, and the next load is a fresh load, not a re-download

#### Scenario: Budget evicts the least recently used, never the pinned

- **WHEN** loading a desired model would exceed the engine's resident budget and an idle, non-pinned model holds the space
- **THEN** that model is unloaded first and reported as evicted; a pinned model is skipped even if it is the least recently used

### Requirement: Reported state is bounded, fresh-dated, and stops on revocation

Worker local-AI reports SHALL be bounded (engine list, model list with sizes and states, effective tuning, endpoint descriptors, fixed error codes — never prompts, completions, engine logs beyond bounded excerpts, credentials, or full process command lines), SHALL carry the time they were observed, and the server SHALL present stale state as last-reported when a Worker is offline. Revoking a Worker SHALL refuse its further reports and commands exactly as revocation refuses tasks.

#### Scenario: Offline Worker's models are last-reported, not live

- **WHEN** a Worker disconnects with models reported loaded
- **THEN** the owner's view shows that state with its observed-at time and marks it stale rather than presenting the models as currently serving

#### Scenario: Revoked Worker cannot report or act

- **WHEN** a Worker is revoked and later submits a local-AI report or tries to claim a queued command
- **THEN** both are refused and no engine action results
