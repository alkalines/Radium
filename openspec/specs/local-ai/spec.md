# local-ai Specification

## Purpose

Managed local inference engines on Worker machines: bounded engine output on failed operations, beside the fixed error codes.

## Requirements

### Requirement: Failed operations carry bounded engine output to the owner

A failed local-AI operation SHALL carry a bounded excerpt of the engine's own output beside its unchanged fixed error code, through the Worker report and the command receipt, readable only through the owner-only local-AI surfaces. The excerpt SHALL be capped, control-stripped, and redacted for token-shaped secrets before it leaves the Worker, and SHALL NEVER contain constructed command lines, environment values, passwords, prompts, or completions.

#### Scenario: A model the engine cannot load names why

- **WHEN** the owner asks a Worker to load a model and the engine refuses (for example an architecture its bundled runtime does not know, or a missing multimodal projector file)
- **THEN** the failed operation shows the same fixed error code as before plus the engine's own refusal text, captured from the engine's error response on that machine

#### Scenario: A container that dies at startup shows its logs

- **WHEN** a Docker-backed model (vLLM or a custom image) exits during startup and never becomes healthy
- **THEN** the failed operation carries the tail of that container's logs, so the owner sees the startup traceback without leaving Radium

#### Scenario: The excerpt is bounded and redacted

- **WHEN** engine output is thousands of lines or contains a credential-shaped token (a Hugging Face token, a bearer token, or a `token=` assignment)
- **THEN** at most 48 lines of at most 512 characters are reported, and the credential-shaped text is redacted before it leaves the Worker

#### Scenario: No engine output was captured

- **WHEN** an operation fails in a way that produced no engine output (for example the command was refused before any engine call), or the Worker predates excerpts
- **THEN** the failure shows its fixed code and plain-language text with no excerpt, and no "View engine output" affordance is offered

### Requirement: Engine output opens in a terminal pop-up

When a failed operation or model row carries an engine-output excerpt, the owner surface SHALL offer a "View engine output" action that opens a pop-up showing the excerpt as Machine text on the terminal surface, with the operation's fixed code named beside it and a way to copy the excerpt. The pop-up SHALL NOT appear for failures without an excerpt.

#### Scenario: Opening the output of a failed load

- **WHEN** the owner selects "View engine output" on a failed load
- **THEN** a dialog shows the engine's captured output verbatim as terminal text, labelled with the operation and its fixed error code, and copying it yields exactly the captured lines

#### Scenario: The generic failure no longer claims output is withheld

- **WHEN** a failure has a fixed generic code and no captured excerpt
- **THEN** its text says no engine output was captured for this failure and names the retry or on-machine inspection step, instead of stating that engine output never reaches Radium

### Requirement: Owners can force an on-demand Worker re-scan

An owner SHALL be able to queue a signed `refresh` command for a certified Worker. On claiming it, the Worker SHALL re-detect engines, re-list models and hardware, send a fresh bounded report, and receipt `done` — without mutating any engine. Verification matches every other command: an unsigned, forged, non-owner, stale, or replayed refresh is refused with its fixed code and triggers no scan. Queued while offline, it runs on reconnect.

#### Scenario: Refresh advances the reported state now

- **WHEN** the owner queues a refresh for a connected Worker whose last report is minutes old (for example after installing an engine outside Radium)
- **THEN** the Worker claims it, re-scans, and its next stored report carries a current `observedAt` with the fresh engines and models, and the command receipts `done` without any engine mutation

#### Scenario: Forged refresh takes no action

- **WHEN** a refresh claim does not verify as an owner-signed, fresh, unreplayed command
- **THEN** the Worker receipts it failed with the fixed refusal code and runs no scan for it

#### Scenario: Refresh queued while offline runs on reconnect

- **WHEN** the owner queues a refresh and the Worker is offline, then the Worker reconnects
- **THEN** the queued refresh is claimed on the reconnect `sync`, a fresh report follows, and the command receipts `done`

### Requirement: The pull pop-up names which backends can serve the chosen variant

When a custom pull has a resolved variant whose format is known, the pop-up SHALL name, from the format lists the preview Worker reports per engine, which backends can serve that format and which cannot — on the variant choices and on the backend choices — and SHALL NOT claim a verdict for a backend whose format list is unreported or for a variant whose format is unknown.

#### Scenario: A GGUF variant names its serving backends

- **WHEN** the owner resolves a Hugging Face reference whose chosen variant is a GGUF file and the preview Worker reports Docker Model Runner and Ollama serving `gguf` while Hipfire and vLLM (Docker) do not
- **THEN** the variant row names Docker Model Runner and Ollama as serving it, and the backend choices mark Hipfire and vLLM (Docker) as not serving GGUF

#### Scenario: Hipfire's registry-only path is explained in words

- **WHEN** the owner chooses Hipfire for a pull whose variant format is `gguf` or a safetensors format
- **THEN** the pop-up explains that Hipfire does not convert GGUF or safetensors weights into its own shape and pulls only models from its own registry, and names a backend that can serve the variant instead

#### Scenario: Unknown format claims nothing

- **WHEN** the resolved reference carries no format evidence (for example a bare engine tag)
- **THEN** the pop-up shows no serving or not-serving verdict for any backend and the pull proceeds on the Worker's own checks

### Requirement: A proven-incompatible backend and variant pairing cannot queue a pull

When the preview Worker's report (or a selected Worker's preflight verdict) proves the chosen backend cannot serve the chosen variant's known format, the pop-up SHALL block continuing past Configure and block the Pull action with that reason named, and SHALL NOT offer "Pull anyway" for it; an unknown format or an unreported format list SHALL NOT block.

#### Scenario: GGUF paired with Hipfire is refused before anything downloads

- **WHEN** the owner chooses Hipfire and a GGUF variant on a Worker whose report proves Hipfire serves only its own format
- **THEN** the pop-up names Hipfire as unable to serve GGUF, disables continuing and pulling with that reason, and no pull command is queued

#### Scenario: Pull anyway never overrides a format refusal

- **WHEN** a preflight verdict names serving backends that exclude the chosen backend for the variant's known format
- **THEN** "Pull anyway" is not offered for that pairing, while hard insufficiencies that a pull could still survive (memory, disk, a missing engine) keep their existing confirmation

#### Scenario: The default backend prefers one that serves the format

- **WHEN** the owner has not chosen a backend and the resolved variant's format is known
- **THEN** the default backend is an available backend that serves that format when one exists, falling back to the previous preference (Docker Model Runner first, then any available backend) only when none is proven to serve it

### Requirement: The pull pop-up offers a searchable catalogue

The pull pop-up's first step SHALL present a Catalogue holding the built-in serving presets and, when the preview Worker reports one, Hipfire's pullable registry entries. Hipfire entries SHALL show tag, size and quant when known, whether that Worker already has the entry pulled, and Hipfire as their backend. The catalogue SHALL be searchable by tag, file name, or quant.

#### Scenario: Hipfire registry tags are browsable and searchable

- **WHEN** the owner opens Pull model and the preview Worker reports Hipfire installed with registry entries such as `qwen3.5:9b`
- **THEN** the catalogue lists the entry with its tag, size, and quant, marked pulled only when the preview Worker reports it downloaded, and typing `bonsai` in the search narrows the list to matching tags

### Requirement: The custom path lives in an accordion below the catalogue

Below the catalogue, a collapsed-by-default Accordion titled "Custom model" SHALL hold the custom-reference path. Opening it SHALL select that path, and selecting a catalogue entry SHALL select the catalogue path. When no Worker reports any catalogue entries, the catalogue area SHALL say so honestly and point at the accordion instead of showing an empty list.

#### Scenario: The custom path lives in the accordion below

- **WHEN** the owner opens the "Custom model" accordion and pastes a Hugging Face reference
- **THEN** it resolves on the preview Worker exactly as the custom path did before, and the catalogue entries above are no longer the selection

#### Scenario: No catalogue reported yet

- **WHEN** no online Worker reports presets or a Hipfire registry
- **THEN** the catalogue area states that no catalogue entries were reported yet and points at the custom model accordion instead of rendering an empty choice list

### Requirement: A catalogue Hipfire entry pulls its registry tag with Hipfire

Selecting a Hipfire catalogue entry and confirming through Workers and Review SHALL queue one pull per selected Worker with Hipfire as the backend and the entry's tag as the reference, with no variant or context to choose. Draft sidecar tags that the Hipfire registry pulls alongside a base model SHALL NOT be offered as catalogue entries. A Worker whose Hipfire cannot answer the registry listing contributes no catalogue entries and the rest of the pull flow is unaffected.

#### Scenario: Pulling a catalogue entry queues a Hipfire pull per Worker

- **WHEN** the owner selects `qwen3.5:9b` from the catalogue, picks two Workers, and confirms at Review
- **THEN** each selected Worker receives one signed pull naming Hipfire and `qwen3.5:9b`, and the Review summary names Hipfire as the backend

#### Scenario: Draft sidecars are not catalogue entries

- **WHEN** the Worker's Hipfire registry listing includes a draft tag such as `qwen3.5:9b-draft`
- **THEN** the catalogue does not offer it as a standalone entry, because the base model's pull already fetches its declared sidecars

#### Scenario: A silent Hipfire leaves the catalogue to the presets

- **WHEN** the preview Worker's Hipfire binary and container both fail to answer the registry listing
- **THEN** the catalogue shows the presets (or the honest empty state) with no Hipfire entries, and the custom accordion path works unchanged

### Requirement: Hipfire model unload preserves the service

Local AI SHALL distinguish unloading a Hipfire model from stopping Hipfire itself. The stop-mapped unload SHALL disclose its brief service interruption.

#### Scenario: Unload a resident model

- **WHEN** the owner unloads the resident model on a managed Hipfire daemon
- **THEN** Hipfire returns ready without prewarming a default, downloaded models remain listed, and a failed restart is reported as a failure. A stale unload targeting a different model does not interrupt the new resident.

#### Scenario: Hipfire stops responding

- **WHEN** a Worker reports the Hipfire Docker backend offline
- **THEN** the model list warns the owner and offers recovery. If inventory cannot be read, the last known entries from this Worker session remain visible without live residency until a fresh listing replaces them, including an empty listing.

### Requirement: An installed Docker daemon can be recovered from Backends

The Worker SHALL distinguish installed Docker daemons from reachable ones. Owners SHALL be able to recover a managed Hipfire or Ollama daemon without selecting a model or leaving Local AI.

#### Scenario: A stopped container or installed image is offline

- **WHEN** the daemon does not answer and its managed container is stopped or only the Docker image is present
- **THEN** Backends shows Offline and Start rather than Available or Install. A start reuses the container when present and the next healthy report restores availability.

#### Scenario: An unresponsive running daemon

- **WHEN** the managed container is running but its endpoint does not answer
- **THEN** Backends offers Restart. A recovered endpoint needs no restart, and a failed Docker command reports failure without discarding weights.

#### Scenario: Only the owner can initiate recovery

- **WHEN** a stale or offline Worker is shown, or an invalid or unauthorized daemon command arrives
- **THEN** no daemon action runs. Model-specific starts still require a model and keep their existing semantics.

### Requirement: Engines are detected and reported; installation is explicit, never implicit

The Worker SHALL report each supported engine as available with its version, or unavailable with a fixed reason, based only on what is present, plus whether an install command can ready it, it needs privilege, or it needs owner instructions. Detection, reporting, pulls, and starts MUST NOT install anything; installation happens only through an explicit owner install command.

#### Scenario: Engine missing on the machine

- **WHEN** a Worker has no Ollama binary and no reachable Ollama service
- **THEN** the reported state names Ollama unavailable with a reason, and the other detected engines still report normally

#### Scenario: Detection installs nothing

- **WHEN** state reporting runs on a machine with no local engines at all
- **THEN** no engine, image, or model is downloaded and the report simply shows every engine unavailable

#### Scenario: Install completes the unprivileged steps

- **WHEN** the owner queues an install for a Docker-backed engine whose image is not present, or for Ollama on a machine with no binary
- **THEN** the Worker pulls the engine image or installs the user-space binary under its own state directory, reports the engine ready on its next report, and downloads no model weights

#### Scenario: A privileged step without a password becomes instructions

- **WHEN** an install step needs privilege (for example a missing Docker binary) and the owner supplied no sudo password
- **THEN** the Worker completes every unprivileged step, reports the privileged remainder as exact owner instructions, and installs nothing privileged

#### Scenario: A supplied sudo password is ephemeral

- **WHEN** the owner supplies a sudo password with an install command
- **THEN** it travels sealed to that Worker for that one command, is used only to authorize that install's privileged steps, and is never stored on the server, persisted on the Worker, logged, placed in a process argument list, or echoed in any report or error

#### Scenario: Instructions-only engines are never faked

- **WHEN** an engine's remaining setup is enabling Docker Model Runner's host audience or running Hipfire's installer
- **THEN** install reports those exact owner steps and does not claim the engine became ready

#### Scenario: A later privileged install asks again

- **WHEN** a later install on the same Worker needs a privileged step
- **THEN** no earlier password is reused or remembered: the owner supplies one again for that command, or the privileged steps are skipped and reported as instructions — unless the owner has stored a sudo credential on that Worker (see the stored-credential requirement below), which authorizes the step instead

#### Scenario: The password is offered only where a privileged step can run

- **WHEN** the owner opens Install… for a backend whose install runs unprivileged (a user-space binary) or is instructions-only
- **THEN** no password field is offered, and the pop-up says so plainly instead of collecting a password that would never be used

#### Scenario: A wrong password fails honestly and is not retried

- **WHEN** the owner supplies a password that is wrong, expired, or for an account that may not use sudo
- **THEN** the install stops without installing privileged steps, reports the sudo outcome describing that possibility, retains nothing to retry with, and the owner may re-run with a corrected password or follow the listed steps himself

#### Scenario: Docker present but socket access refused is named as sudo access

- **WHEN** the Docker binary is present on a Worker but the daemon socket refuses the Worker account (permission denied), so the normal-user probe fails
- **THEN** detection reports that Docker needs sudo access — a state distinct from Docker missing or unreachable — the surface names that remedy instead of "Docker unavailable", and a Docker operation refused the same way reports the sudo outcome rather than a generic failure

#### Scenario: Install with a one-time password leaves host groups alone

- **WHEN** the owner runs Install with a one-time sudo password for a Docker-backed backend whose socket access was refused
- **THEN** the Worker uses sudo to access Docker and pull the runtime image for that install without changing host group membership; later operations without usable Docker access still report that Docker needs sudo access

#### Scenario: A succeeded retry clears the failure it fixed

- **WHEN** an operation fails (for example an install that needed sudo) and a later operation on the same target succeeds, or an engine-wide install succeeds after access failures on that engine
- **THEN** the earlier failure leaves the reported operations, so the owner's surface no longer shows an issue that was fixed; unrelated failures on other targets remain

#### Scenario: A finished success leaves the surface

- **WHEN** an operation finishes successfully
- **THEN** its row leaves the owner's surface (running operations stay visible while they run, and failures stay until a retry fixes them), so a completed "Done" is not left standing where the result it produced belongs

#### Scenario: A sudo refusal shows the exact steps where it failed

- **WHEN** an install finishes needing sudo and no password was supplied
- **THEN** the failure on the owner's surface describes the sudo outcome in words and shows that backend's exact remaining owner steps inline, not only after re-opening the install pop-up

### Requirement: A stored sudo credential on the Worker

The Worker SHALL hold an owner-stored sudo password only in its own machine-local credential storage, delivered as an owner-signed sealed command. Local AI SHALL use it only for its own privileged work on that Worker, and reports SHALL show only whether one is stored.

#### Scenario: The owner stores, replaces, or removes the credential from Workers settings

- **WHEN** the workspace owner sets, replaces, or removes a Worker's sudo password in Settings → Workers
- **THEN** the value travels sealed to that Worker only and is stored in that Worker's machine-local credential storage, the server holds no plaintext copy, and the surface shows the stored/not-stored state from the Worker's report without ever displaying a value

#### Scenario: A stored credential authorizes later installs without asking again

- **WHEN** a later install on that Worker needs a privileged step and the install command carries no password of its own
- **THEN** the Worker authorizes the step with the stored credential and no password is asked again; an install command carrying its own password uses that one-time password for that command instead, leaving the stored credential unchanged

#### Scenario: Docker access runs through the stored credential when the account is refused

- **WHEN** the Docker daemon socket refuses the Worker account and a sudo credential is stored on that Worker
- **THEN** Docker-backed detection, listing, pulling, and loading run through sudo without changing host group membership, and the engine reports available instead of socket-refused, while the same machine with nothing stored still reports that Docker needs sudo access

#### Scenario: The stored credential is confined to Local AI

- **WHEN** a sudo credential is stored on a Worker
- **THEN** only Local AI's privileged installs and Docker access use it: chat Bash/edit tools never receive it, and it is never placed in a process argument list, log, report, or error

#### Scenario: A stored credential that stopped working is named and fixable where it lives

- **WHEN** the stored password is wrong, expired, or for an account that may not use sudo
- **THEN** the privileged step fails with the sudo outcome, the owner's surface says the stored password may no longer work and points to Settings → Workers to update it, and the stored entry remains until the owner replaces or removes it

#### Scenario: Removing the credential or forgetting the Worker drops it

- **WHEN** the owner removes the stored credential, or the Worker identity on that machine is forgotten or replaced
- **THEN** the stored entry is deleted on the machine and later privileged steps fall back to the one-time password or owner instructions exactly as if nothing had been stored

### Requirement: GPU passthrough follows the detected vendor

Docker-backed launches SHALL request GPUs through mechanics that match the machine's detected GPU vendor instead of one `--gpus` form for every host: a generic GPU request resolves to NVIDIA's runtime/CDI path, AMD's ROCm device passthrough, or Intel's DRM passthrough as detected, and a launch Docker refuses for GPU-discovery reasons retries once through the detected vendor's fallback. GPU flags an operator declared explicitly (device or runtime tokens) SHALL launch verbatim.

#### Scenario: An NVIDIA host without CDI discovery retries through the NVIDIA runtime

- **WHEN** a launch requesting `--gpus` fails because Docker cannot discover a GPU vendor through CDI
- **THEN** the half-created container is removed and the launch retries through the NVIDIA container runtime with all devices visible, instead of failing the load generically

#### Scenario: Detected AMD or Intel hardware gets device passthrough up front

- **WHEN** the Worker's hardware enumeration names AMD or Intel GPUs and a launch carries a generic `--gpus` request
- **THEN** the launch substitutes that vendor's device passthrough (ROCm devices for AMD, DRM devices for Intel, with the render/video groups) before the first start attempt, rather than spending a failed container on a request form those stacks cannot honour

#### Scenario: A stale container never blocks the next launch

- **WHEN** an earlier attempt left a created-but-never-started (or exited) container carrying the launch's name
- **THEN** the launch removes that stale container and proceeds, instead of failing on the name conflict

#### Scenario: A missing host group does not strand the launch

- **WHEN** Docker refuses a launch because a `--group-add` group named in the launch does not exist in the host's group file
- **THEN** the created container is removed and the launch retries with the device passthrough kept but the group additions dropped, instead of failing the load

#### Scenario: A container that exits during startup fails promptly

- **WHEN** a just-launched container exits (or never reaches the running state) while the adapter polls its health endpoint
- **THEN** the startup fails promptly instead of waiting out the full health deadline, so the owner sees the failure — and can inspect the exited container's logs — within seconds

#### Scenario: A preset needing another vendor fails before launching

- **WHEN** the owner loads or installs a preset whose recipe needs a GPU vendor this Worker does not have, and the preset carries no variant for the detected vendor
- **THEN** the operation fails as unsupported without creating a container or pulling the image, instead of launching a container whose engine can never see a usable device on this hardware

#### Scenario: Operator-declared GPU flags launch verbatim

- **WHEN** a declaration or profile names its own GPU mechanics (explicit devices or runtime)
- **THEN** no vendor rewrite or fallback alters them, on either the first attempt or a retry

#### Scenario: vLLM (Docker) resolves the official image for the detected vendor

- **WHEN** the owner installs, pulls, or loads with vLLM (Docker) and the profile names no image, on a Worker whose detected hardware is NVIDIA, AMD, Intel, or Ascend
- **THEN** the official vLLM image for that vendor is pulled and launched (CUDA, ROCm, XPU, or Ascend respectively), a profile-named image always wins over the resolution, and unknown detection keeps today's CUDA default

#### Scenario: A plain single-GPU vLLM launch still requests the GPU

- **WHEN** the owner loads a model on vLLM (Docker) with a plain profile (context and KV-cache choices only — no GPU flags, no device, single-GPU distribution)
- **THEN** the launch carries the generic GPU request the shared runner resolves for the detected vendor, so the container can see a device at all, instead of starting device-less and dying inside the engine; an explicit `cpu`/`none` device in the profile remains the one way to launch with no GPU request, and verbatim GPU flags still launch untouched

### Requirement: Model lifecycle runs through one engine interface

Each adapter SHALL support the same lifecycle — list, pull/create, inspect, load, unload, remove, start, stop, health — against its engine's own management surface, reporting an operation the engine cannot do natively as unsupported instead of faking it. Engine failures SHALL surface as bounded fixed-code errors, and a failed pull or remove MUST NOT stop or corrupt models already running.

#### Scenario: DMR model pull goes through its native endpoints

- **WHEN** the owner queues a pull of a model on a Worker whose DMR adapter is available
- **THEN** the Worker creates the model through DMR's native management endpoint and reports the model once DMR lists it, without the server speaking to DMR

#### Scenario: A DMR model is named by its tag, never its digest

- **WHEN** Docker Model Runner lists a model whose native record carries a content digest as its id and a human tag beside it (for example `ai/smollm2:360M-F16`)
- **THEN** the reported model is identified and displayed by that tag with the digest reported separately as its digest, and load/unload/remove address the model by the tag

#### Scenario: Failed pull leaves running models alone

- **WHEN** a model pull fails part-way (registry unreachable, disk full)
- **THEN** the command reports the failure, any partially pulled model is shown as failed or absent rather than runnable, and models that were running keep serving

#### Scenario: Unload frees the model without deleting it

- **WHEN** the owner unloads a loaded model on an engine with a native unload, or stops its serving process where none exists
- **THEN** the model leaves memory/VRAM, stays in the catalogue with its on-disk size, and can be loaded again without re-download

#### Scenario: Unsupported operation is reported, not faked

- **WHEN** an engine has neither native unload nor a supported stop mapping
- **THEN** the report names unload unsupported for that engine rather than claiming a state the engine never reached

#### Scenario: A DMR model loads through a preload the engine can refuse

- **WHEN** the owner loads a Docker Model Runner model whose backend cannot serve it (for example a safetensors model its backend refuses for requiring custom code)
- **THEN** the load fails with its fixed code plus the engine's own refusal text beside it, the model is not reported loaded, and no other model is disturbed

#### Scenario: A loaded DMR model reports resident, an unloaded one does not

- **WHEN** the Worker reports DMR models after one was loaded through the engine and another was unloaded through it
- **THEN** the resident model reports loaded and the unloaded model reports unloaded, each still listed by its tag with its on-disk size

#### Scenario: A model needing custom code is refused by DMR and pointed at vLLM

- **WHEN** a safetensors model on Docker Model Runner needs custom code its vLLM backend will not execute without trust-remote-code
- **THEN** the load fails with the engine's refusal beside its fixed code, no trust-remote-code override is offered for Docker Model Runner (upstream removed it from its runtime-flag allowlist), and the failure guidance names Radium's vLLM (Docker) engine — where the flag passes as an extra launch argument — as the path

### Requirement: Models declare capabilities; only routed kinds become Gateway models

Every managed model SHALL declare the capability kinds it can serve (chat completions, embeddings, image generation, OCR, and extensible future kinds such as video), and the declared set SHALL come from the engine's own metadata or, for custom images, from the operator's declaration. A capability the Gateway cannot route today SHALL be reported and stored as such and MUST NOT be advertised as a chat model, coerced into the chat-completions shape, or offered for selection as one.

#### Scenario: OCR-only custom model is not a chat model

- **WHEN** a custom image declares an OCR capability and no chat capability
- **THEN** the model appears in the local catalogue as OCR-only and does not appear among chat-completion models or Gateway chat providers

#### Scenario: Undeclared capability is not invented

- **WHEN** an engine lists a model without capability metadata and no operator declaration covers it
- **THEN** the model is reported with unknown capabilities and is not routable until a capability is declared

### Requirement: Management commands are owner-authorized, sealed, and single-claim

Local-AI management commands (pull, load, unload, remove, start, stop, retune, configure, relocate, install, uninstall, resolve, preflight, and the sudo-credential kinds) SHALL be owner-created signed and sealed payloads verified by the Worker before acting, claimed atomically exactly once and never replayable. Unsigned or stale commands SHALL be refused, and an install command's optional sudo password SHALL be used in memory for that command only, never stored or reported.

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

Each engine/model SHALL accept a tuning profile validated against its engine's schema before storage, applied on the next (re)start, and reported back as effective values; out-of-schema values SHALL be refused and drift SHALL be visible. The owner surface edits profiles in pop-up dialogs, offering only fields the engine applies, with the footprint estimate recomputed live.

#### Scenario: Invalid tuning refused with the field named

- **WHEN** the owner saves a context length or device selection the engine schema does not allow
- **THEN** the save is refused naming the offending field and the running engine keeps its previous profile

#### Scenario: Loopback is the default bind

- **WHEN** an engine serves a model under a default tuning profile
- **THEN** its endpoint binds to loopback on the Worker host only, and a non-loopback bind appears in reported state only after an explicit owner opt-in

#### Scenario: Only applicable fields are offered, with a live estimate

- **WHEN** the owner edits configuration for a pulled model whose facts (weights size, KV evidence, trained maximum) and machine VRAM are known, and raises its context length
- **THEN** the surface shows only knobs its engine applies, bounds the context at the trained maximum (beyond it, only as labelled experimental), and recomputes the estimated footprint at the new context before anything is saved or restarted

#### Scenario: Trust remote code is a per-model vLLM choice, named in the review

- **WHEN** the owner loads a model on vLLM (Docker) whose repository ships custom modeling code and enables trust remote code for that model (or in the engine defaults, where no exact per-model profile exists)
- **THEN** that model's launch carries `--trust-remote-code` and the load review names the choice before anything queues, while models whose saved profile does not enable it launch exactly as before and Docker Model Runner never gains the override

#### Scenario: KV cache dtype choices are values vLLM accepts, and legacy saved values migrate visibly

- **WHEN** the owner opens the load dialog for a vLLM (Docker) model
- **THEN** the KV cache dtype choices offered are values current vLLM accepts (`float16`, `bfloat16`, `fp8` and its explicit variants, or the engine default), and a previously saved legacy value (`fp16`, `bf16`, `q8_0`, `q4_0`) is presented in its normalized valid form (`float16`, `bfloat16`, `fp8`) so saving the dialog migrates it instead of silently re-saving a value the engine refuses at launch

#### Scenario: The load fit budgets by GPU memory utilization, and the reservation is named

- **WHEN** the owner sets a GPU memory utilization below 100% for a vLLM (Docker) model (or the engine default carries one) and views the load fit
- **THEN** the fit compares the estimate against that utilization share of the selected VRAM as its budget, the meter reads against the budget, and the breakdown names that vLLM reserves up to the budget (the rest of the card stays spare) — so a full-looking card after load reads as the engine's reservation, not a load surprise; with no utilization saved, the fit compares against the full selected VRAM as before

#### Scenario: An explicit KV cache size overrides utilization sizing, for deliberate headroom

- **WHEN** the owner saves an explicit KV cache memory size for a vLLM (Docker) model (for example the byte value vLLM's own startup log suggests)
- **THEN** the launch passes that exact size and omits the utilization flag it overrides, the dialog names the override and its headroom trade-off where the value is set, and models without the field launch with automatic sizing exactly as before

#### Scenario: A measured load size sizes later fits at its real footprint

- **WHEN** a vLLM (Docker) model has loaded once on a Worker and its startup log measured the weights memory that load took (which for custom-code loaders can far exceed the download size), and the owner later views a load fit or the VRAM pressure for that model — including after a Worker restart
- **THEN** the estimate's weights term uses that measured loaded size instead of the download size, so a utilization budget the real weights alone exceed reads as exceeding before anything queues; models never measured keep sizing from their download size exactly as before

#### Scenario: A measured footprint prices the fit at the measured total, found anywhere in the log

- **WHEN** a vLLM (Docker) model's startup log carries the engine's measured usage line (consumed weights-plus-runtime, peak activations, and graph memory) — or only its loader line, when memory profiling was skipped — anywhere in a long boot log, and the owner later views a fit for that model on that backend
- **THEN** the estimate basis is that measured non-KV footprint plus KV for one request at the sizing context plus the fixed margin only (no overhead multiplier over a measured total), sourced from the model's own report rather than a sibling on another engine; unmeasured models keep the download-size band exactly as before

#### Scenario: A failed load still records the measured size its log printed

- **WHEN** a vLLM (Docker) load fails — the container exits or never becomes healthy — after printing its loader-measured weights memory (for example because the saved utilization budget is smaller than the real loaded size), and the owner later views a fit for that model
- **THEN** the estimate sizes from that measured size exactly as after a healthy load, so the budget the real weights alone exceed reads as exceeding before anything queues again; the failure's own report, excerpt, and guidance are unchanged, and a failed start whose log measured nothing records nothing

#### Scenario: A looped-layer model sizes its KV cache per loop

- **WHEN** a model's resolved config declares that its layers run in more than one loop (a loop count, or per-loop loss weights), and a footprint is estimated at a chosen context
- **THEN** the KV term is sized per loop-applied layer rather than per physical layer, so a two-loop model prices twice the per-token KV of its physical layer count; configs with no loop evidence size per physical layer exactly as before

#### Scenario: Extensible-cache and eager behaviour are labelled switches with stated defaults

- **WHEN** the owner opens the load settings for a vLLM (Docker) model, including one whose saved profile predates these fields
- **THEN** Advanced Options offers a Disable extensible KV cache switch (on unless explicitly saved off, passing the classic-sizing flag at launch) and an Enforce eager switch (off unless saved on, passing the no-compile/no-graph-capture flag at launch), a hand-typed copy of either flag saved in Extra launch arguments opens in its switch instead of duplicated, and saving any other engine's model carries neither field

#### Scenario: A reasoning parser separates thinking from the answer on vLLM

- **WHEN** the owner picks a reasoning parser for a vLLM (Docker) model in its load settings (or the engine defaults), including a hand-typed `--reasoning-parser` previously saved in Extra launch arguments, which opens in the parser choice instead of duplicated
- **THEN** that model's launch passes the parser flag so the engine returns thinking and final answer as separate fields, the Review summary names the parser, and the chat surface renders the thinking apart from the answer; with no parser saved the launch is byte-identical to before (thinking stays inline in the answer text), and saving any other engine's model carries no parser field

#### Scenario: A tool-call parser makes vLLM return structured tool calls

- **WHEN** the owner saves a tool-call parser name for a vLLM (Docker) model in its load settings (or the engine defaults), including hand-typed `--tool-call-parser` / `--enable-auto-tool-choice` previously saved in Extra launch arguments, which open in the parser choice instead of duplicated
- **THEN** that model's launch enables auto tool choice and passes the parser so the engine returns structured tool calls instead of tool markup as answer text, the Review summary names the parser, and registration advertises tool support for the offer; with no parser saved the launch is byte-identical to before, and saving any other engine's model carries no parser field

#### Scenario: Hipfire's idle unload is a named, owner-settable choice

- **WHEN** the owner opens the load settings for a Hipfire model (or Hipfire's Default loads…)
- **THEN** the surface names Hipfire's own idle unload — its daemon unloads a model after idle time (300 seconds by an unconfigured Hipfire, `0` = never) while the daemon stays up and the next request reloads it — and offers the idle-unload seconds as a Hipfire-only field whose saved value the next Hipfire (re)start carries (`--idle-timeout` to the owned daemon or the Radium container's serve command); with no value saved, no flag is passed and Hipfire's own configuration governs, and saving any other engine's model carries no such field

#### Scenario: A saved Hipfire serve setting applies on the next load, even while its daemon is already up

- **WHEN** the owner saves an idle-unload timeout of `0` (never unload), a context length, or a KV cache precision for a Hipfire model and loads it, while a Hipfire daemon (or the Radium container) is already serving on that Worker
- **THEN** that load restarts the daemon — or recreates the Radium container, its model/config/kernel volumes untouched — carrying the saved values (`--idle-timeout`, `--max-seq`, `--kv-mode`), so a saved `0` stops the model unloading itself and the served context and KV precision are the chosen ones; a load whose saved serve settings match what this Worker process last started the daemon/container with, and any load with none saved, does not restart anything and behaves exactly as before

#### Scenario: A Hipfire restart Radium causes keeps the owner's model resident

- **WHEN** Radium restarts the Hipfire daemon or recreates its container (to apply saved serve settings, or to start serving), and a model was resident before the restart — or the load that caused the restart names a model
- **THEN** the restarted daemon pre-warms that model (the load's model when one is named, else the previously resident one) instead of Hipfire's configured default model, so the owner's model does not flip to Unloaded while an unrelated default model shows Loaded; a start that names no model and holds no resident model pre-warms nothing extra, and the daemon's own crash-respawn behaviour is unchanged

#### Scenario: A split K/V Hipfire cache sizes at both axes

- **WHEN** a Hipfire daemon reports it loaded a model with a split KV layout (for example `K=fwht2 V=q8`, the pair a saved `fwht2` precision seeds), and a footprint is estimated at a chosen or served context
- **THEN** the KV term includes both axes and their per-head scales. For eight full-attention layers, four KV heads of width 256 and 32,768 tokens, `fwht2` with Q8 values needs 340 MiB and Hipfire FP8 needs 516 MiB.

#### Scenario: Local Hipfire fit and manual context

- **WHEN** the installed engine reports a memory projection for the model
- **THEN** package and Web use its non-cache costs once and its matching cache stride, even offline. A different precision recalculates the stride from geometry or labels the estimate incomplete. An unavailable projection falls back to checkpoint evidence. The resident estimate follows served settings even when a saved draft differs.

#### Scenario: Offline Hipfire cache calculation

- **WHEN** an installed Hipfire file provides decoder geometry but the registry is unreachable and the native projection is absent or describes another precision
- **THEN** the Worker supplies the installed geometry. The load preview and resident model show KV bytes at the chosen or served window, including the per-token rate, and distinguish the full-window estimate from current device-wide VRAM use. An invalid or incomplete header does not break inventory or supply guessed dimensions.

#### Scenario: Choose a fitting Hipfire window

- **WHEN** the owner adjusts context or precision in the load dialog
- **THEN** the full-window estimate updates in place with one total per step. With enough evidence the owner can apply an estimated fitting context within the model and engine limits. An unknown cache cost offers no fitting shortcut. The load preview uses free device memory when reported, otherwise total VRAM. Hipfire never counts system RAM a second time as an offload pool. Engine default previews automatic sizing, and the row distinguishes served context from a trained maximum.

#### Scenario: Hipfire offers context and KV precision at load, sized live

- **WHEN** the owner opens the load settings for a Hipfire model
- **THEN** the surface offers the context-length slider and input (bounded by the trained maximum where known, beyond it only as labelled experimental) and a KV cache precision choice among the values Hipfire accepts (`q8`, `fp8`, `bf16`, `fwht4`/`fwht3`/`fwht2`, or the Hipfire default), recomputing the footprint estimate live at the chosen context and precision; the KV choice names KV-cache precision only — the weight quantization stays the pulled MQ variant, a pull-time choice the load settings never rewrite — and a legacy saved spelling opens in its normalized Hipfire form

### Requirement: Custom images declare their own contract

An operator MAY register a custom engine image by declaring on the machine its image, launch command, endpoint, health probe, and capability kinds. It SHALL be managed like any engine but MUST NOT be required to speak the OpenAI chat-completions API, and its secret values MUST NEVER reach the server.

#### Scenario: Model-specific image runs without stock vLLM semantics

- **WHEN** the owner queues a start for a custom Unlimited-OCR-style image whose endpoint is not chat completions
- **THEN** the Worker launches the declared command, health-checks the declared endpoint, and reports the model under its declared OCR capability

#### Scenario: Custom image secrets stay on the machine

- **WHEN** a custom image declaration names secret environment variables
- **THEN** the values are read from the machine's own configuration, and no secret value appears in any report or server record

### Requirement: Known serving recipes are presets in code, managed like any engine

The package SHALL carry a registry of known serving recipes (image, launch arguments, GPU flags, health, capabilities, default context, estimate evidence). A preset SHALL be offered as a pull option in the pull flow and SHALL NOT be listed as a model before its image is on the machine; once pulled it starts through the normal manager path. Adding one needs only a registry entry and test; machine-local declarations override presets by id.

#### Scenario: Unlimited-OCR runs from its preset, not a hand-typed form

- **WHEN** an owner or host agent starts the Unlimited-OCR preset on a Worker with Docker and a GPU
- **THEN** the declared dedicated vLLM image launches `baidu/Unlimited-OCR` with its required logits-processor and remote-code flags and the profile's context as `--max-model-len`, health-checks on its declared path, and reports the model under its OCR capability

#### Scenario: A preset is a pull option, not a forced model

- **WHEN** a Worker reports state before a preset's image has ever been pulled
- **THEN** no model entry lists the preset, the pull flow offers it as an option naming its image and capabilities, choosing it pulls exactly the preset's image, and the model appears in the catalogue only once that image is present

#### Scenario: A pulled preset appears without re-proving image presence

- **WHEN** Install pulls a preset's image — including under the one-command privilege while the Worker's own account still cannot inspect images — and reports success
- **THEN** the preset lists as a model in the same session's reports (unloaded unless its container runs), without the listing depending on a normal-user image check that the privileged pull just bypassed

### Requirement: The host-local CLI manages engines without a server

The standalone package SHALL expose the manager's operations as a host-local CLI printing bounded results, usable on that machine with no Radium server. It SHALL NOT accept server credentials or prompt for a sudo password, and anything it starts SHALL appear identically in the Worker report afterwards.

#### Scenario: An on-host agent runs a preset end to end

- **WHEN** an agent on the Worker machine installs a preset's image through the CLI and starts the preset
- **THEN** the engine container serves on loopback and the next Worker report lists the model loaded under its declared capabilities, ready for the owner to register or not

#### Scenario: CLI output carries no secrets

- **WHEN** the CLI starts a custom image whose declaration names secret environment variables
- **THEN** no secret value appears in its output, errors, or any file it writes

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

### Requirement: Serving load and concurrency capacity are visible without fabrication

Where an engine reports in-flight and waiting request counts, reported state SHALL carry them per model; where it does not, counts SHALL be absent rather than estimated or zero-filled. The settings surface SHALL show estimated VRAM pressure (loaded models against machine VRAM), configured concurrency capacity, and resident-budget pressure as banded meters paired with text labels.

#### Scenario: Subagents queue visibly on one loaded model

- **WHEN** several subagents send requests to one loaded vLLM-family model and some are running while others wait for a slot
- **THEN** the model shows its running and waiting counts, waiting renders as an attention cue in words and colour, and its configured concurrency capacity is visible beside them

#### Scenario: Loaded models press on VRAM together

- **WHEN** the sum of loaded models' estimated footprints approaches or exceeds the machine's VRAM
- **THEN** the Worker surface shows that pressure as an elevated or critical meter with the spill/shortfall named in text, before another load is attempted

#### Scenario: An engine without load reporting shows no counts

- **WHEN** a loaded model runs on an engine that exposes no request counts
- **THEN** its row shows capacity and footprint cues only, with no running/waiting numbers presented as measured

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

#### Scenario: DMR safetensors weights load on vLLM (Docker) without a second download

- **WHEN** the owner pulls a safetensors repository reference into vLLM (Docker) and identical weights already sit in Docker Model Runner's extracted bundle store on this Worker
- **THEN** the pull imports them by bind-mounting that bundle directory into the vLLM container — no download and no copied bytes on the same filesystem — the Docker Model Runner copy is untouched, and loading serves the model from the mounted directory

#### Scenario: A DMR tag reference resolves to its Hugging Face repository

- **WHEN** the owner pulls a Docker Model Runner model into vLLM (Docker) by its DMR tag form (`huggingface.co/<owner>/<repo>:latest`, as Docker Model Runner names Hugging Face pulls)
- **THEN** resolution queries the `<owner>/<repo>` repository (the Docker `:latest` tag is not part of a Hugging Face repo id), identical local weights import when present, and a container-side download uses that same repository id — never the host/tag form and never a container slug as the model argument

#### Scenario: An imported vLLM model still loads after a Worker restart

- **WHEN** weights were imported into vLLM (Docker) from a local directory, the Worker restarts (so the instance is listed container-derived, by its container slug), and the owner loads it again
- **THEN** the launch bind-mounts the recorded local weights directory and serves from inside the container, instead of passing the slug to the hub as if it were a repository; a recorded directory that no longer exists falls back to the hub repository reference rather than a dead mount

#### Scenario: A hub-slug instance with no recorded entry fails honestly before launching

- **WHEN** the owner loads a vLLM (Docker) instance addressed only by its hub-derived container slug (`hf-co-…`/`huggingface-co-…`) and no recorded reference or local weights directory exists for it (an instance created before known models were persisted)
- **THEN** the load fails before any container starts, with guidance to remove the instance and load the model again so its weights import or download by repository id, instead of launching a container that dies resolving the slug as a hub repository

#### Scenario: A store bundle linked to its blobs is still indexed

- **WHEN** an engine store's model directory holds symlinks to blob files elsewhere under the same store root (a content-addressed bundle layout)
- **THEN** the digest index still computes that directory's fileset digest by following the file symlinks, so identical weights there can be imported; directory symlinks are never followed

#### Scenario: Cross-filesystem import counts its copy

- **WHEN** the existing copy and the target engine's store root are on different filesystems where linking is impossible
- **THEN** preflight counts the full imported copy against the target root's free space before queueing, instead of claiming zero added bytes

#### Scenario: Hipfire's converted weights share nothing with other engines

- **WHEN** a model exists on a Worker only as Hipfire's converted weights (its MQ/HFQ files), and the owner views its entry or opens its load selector
- **THEN** the model reports the Hipfire format and no other backend is offered as holding or importable for those weights — Docker Model Runner and vLLM (Docker) can serve the same base model only from their own GGUF/safetensors bytes, which a pull downloads separately; and the reverse holds for a GGUF/safetensors entry, which never offers Hipfire as a local import

### Requirement: Context length is sized against the model's limit and the estimate

The resolved reference SHALL expose the model's trained maximum context when its metadata provides one, and preflight SHALL size the footprint at the owner's chosen context length — recomputed live as the choice changes, including the KV-cache term and its dtype where the engine exposes them. Choices beyond the trained maximum SHALL be labelled experimental (rope scaling), never a silent default, and the effective served context SHALL be the profile value, reported back after load.

#### Scenario: Bigger context breaks the fit

- **WHEN** the owner raises context from 8k to 128k in preflight and the KV term pushes the footprint past VRAM into RAM the machine lacks
- **THEN** the verdict flips to insufficient at that context before any pull or load, while the 8k verdict stays fits

#### Scenario: Beyond trained maximum is explicit

- **WHEN** the owner chooses a context above the model's trained maximum from its metadata
- **THEN** the choice is accepted only as a labelled experimental extension, and the warning travels with the profile

#### Scenario: Estimate facts survive a Worker restart

- **WHEN** a model was pulled through Radium (capturing its variant size, KV evidence, and trained maximum) or comes from a preset, and the Worker later restarts
- **THEN** reported state still carries those facts, so the per-model estimate at a chosen context remains computable without re-resolving or re-downloading anything

#### Scenario: A Docker Model Runner context is managed per model

- **WHEN** the owner sets a context length for a safetensors or GGUF model on Docker Model Runner in the load or Default loads dialog, where the dialog sizes the footprint at that context like any other engine's
- **THEN** the saved profile carries the context, the load configures the runner with that context size before the model starts, and the reported model carries the effective context the runner serves, so registration never advertises the trained maximum in its place

#### Scenario: A context the engine cannot apply is not offered as working

- **WHEN** a model's engine has no load-time context knob
- **THEN** its configuration does not present a context field as effective, and the fit still shows sized at the context the engine actually serves — or, where the engine has its own documented default served context, at that default, else at the trained maximum when no served context is reported, labelled with that sizing context — as a banded meter whose wording matches the evidence behind it

#### Scenario: A hybrid model's KV sizes only its full-attention layers, from its nested config

- **WHEN** a resolved model's config nests the decoder settings (for example under `text_config`) and declares most layers linear/recurrent attention with only every Nth layer full attention, and a footprint is estimated
- **THEN** the trained maximum and KV evidence come from the nested decoder config, and the KV term counts only the full-attention layers at the engine's cache element size (Hipfire's default 8-bit KV counts its documented bytes per element, not the generic two-byte default), instead of every physical layer at the trained maximum in the generic dtype

#### Scenario: A Hipfire estimate sizes at Hipfire's own default context for the tag

- **WHEN** a Hipfire model (for example a `qwen3.5:9b` registry tag) has KV evidence but no chosen or served context is known, and its footprint is estimated
- **THEN** the sizing context is the default Hipfire itself loads that tag family at (262,144 for the Qwen3.5/3.6/3.8 families, capped by a smaller trained maximum — not a blanket 32,768, which understates the KV cache Hipfire actually allocates roughly eightfold), while a daemon-reported served context for the resident model always wins over the default

#### Scenario: Hipfire KV evidence is learned from the base checkpoint and persists

- **WHEN** a Hipfire registry model is pulled through Radium (or is reported on a Worker whose persisted facts lack its evidence) and the converted file's own registry repository names the upstream base checkpoint
- **THEN** the Worker prefers the installed config, otherwise learns the trained maximum and KV geometry from the base checkpoint's published config (full-attention layers only), and persists them with the model's facts. Only when neither geometry nor a matching projection is available does the estimate stay a lower bound.

### Requirement: Residency can be automatic without evicting what matters

Owners SHALL be able to set per-model residency (pinned manual, on-demand engine-native loading, idle TTL unload) and a per-engine resident budget evicting least-recently-used idle non-pinned models. Automatic actions SHALL use engine-native mechanisms where they exist, never evict pinned/serving models, and report why where no safe mechanism exists.

#### Scenario: Idle model unloads itself

- **WHEN** a model with a 10-minute idle TTL has served nothing for 10 minutes on an engine with native idle unload
- **THEN** it leaves memory/VRAM, its catalogue entry remains, and the next load is a fresh load, not a re-download

#### Scenario: Budget evicts the least recently used, never the pinned

- **WHEN** loading a desired model would exceed the engine's resident budget and an idle, non-pinned model holds the space
- **THEN** that model is unloaded first and reported as evicted; a pinned model is skipped even if it is the least recently used

#### Scenario: Hipfire's self-unload is named where the model flips state

- **WHEN** a Hipfire model leaves the loaded state on its own (the daemon's idle timeout, with no Radium action), or is shown loaded on Hipfire
- **THEN** its row names the mechanism in plain words — Hipfire unloads idle models automatically after the configured idle time (its 300-second default when unset, never when set to 0), the daemon stays up and the next request reloads the model — instead of the row simply flipping to Unloaded with no cause, and a Radium-side residency idle TTL is never presented as the cause of Hipfire's own unload

### Requirement: The settings surface is model-focused and names backend usability per model

The settings surface SHALL list models as primary entries, backends behind the Backends button beside Pull model. Each entry SHALL show only backends that can serve it — present with its state, available to pull to, or needing install with the reason named — never one that cannot serve it. Its visible action SHALL be Load…/Unload only, its Load… pop-up opening with an engine selector when several backends can serve the entry; Default loads… and any Register SHALL live in its overflow menu.

#### Scenario: One model, two backends holding it

- **WHEN** the same content digest is present on Ollama (loaded) and Docker Model Runner (unloaded) on one Worker
- **THEN** the model entry shows both backends with their own states, and loading or unloading still addresses the backend the owner picked

#### Scenario: A backend that cannot serve the format is not shown

- **WHEN** a model entry is for a safetensors-AWQ model and a detected backend's format list does not include that format
- **THEN** that backend has no chip on the entry at all, while a backend whose matrix includes it reads as available to pull to

#### Scenario: A missing backend is not presented as usable

- **WHEN** a backend the model could use is not installed on the Worker
- **THEN** the entry's chip for it names the missing state (for example not installed, or Docker unavailable), never a bare unavailable marker the owner must decode

#### Scenario: Secondary model actions live in the overflow menu

- **WHEN** the owner views a registerable model entry and opens its overflow menu
- **THEN** the menu offers Default loads… and Register above the destructive Remove…/Uninstall…, the row itself shows no Register or Configure button, and a model that cannot register shows Default loads… with no Register item

#### Scenario: Same weights on two runners are one entry

- **WHEN** identical weights are present on two backends of one Worker (for example pulled through Docker Model Runner and imported into vLLM (Docker))
- **THEN** the surface shows one model entry for them, its backend chips name each runner holding them with its state there, and no second entry for the other runner stands beside it

#### Scenario: Loading on another runner needs no manual pull first

- **WHEN** the owner chooses another runner in the load pop-up's engine selector on a model entry that exists on a different backend (present there, or available to a backend that can serve its format)
- **THEN** the pop-up configures that runner — importing the existing weights locally when they are not yet there — and confirming queues the import and the load in that order, without a separate manual pull step first

#### Scenario: The selector shows the VRAM fit per backend

- **WHEN** the same weights can be served by Docker Model Runner and by vLLM (Docker) and the owner opens the Load… pop-up
- **THEN** each selector row names its backend's state for these weights and its estimated footprint against this Worker's VRAM (approximate where KV evidence sizes it, a labelled lower bound where it does not), and choosing a row re-sizes the pop-up's fit meter for that backend before anything queues

#### Scenario: A missing backend is named in the selector, not offered

- **WHEN** a backend that can serve the weights is not installed on the Worker
- **THEN** its selector row is disabled and names the missing reason in words, and no other backend's row changes

#### Scenario: One serving backend needs no selector

- **WHEN** only one backend can serve a model entry's weights
- **THEN** the Load… pop-up shows no engine selector and configures that backend directly, exactly as a single-backend entry does today

#### Scenario: A loaded model shows Unload even when another backend could serve it

- **WHEN** a model entry is loaded on one backend and another backend on the same Worker could also serve (or import) these weights
- **THEN** the entry's visible action is Unload for the loaded backend, not Load… with the unload buried inside the load pop-up

#### Scenario: Several loaded copies unload through the selector

- **WHEN** the same weights are loaded on two backends of one Worker at once
- **THEN** the entry's visible action is Unload… opening the pop-up's engine selector, which names each backend's state, and confirming unloads only the backend the owner picked — no loaded copy is unloaded implicitly with another

#### Scenario: A sizeless DMR and vLLM pair is still one entry

- **WHEN** the same weights are present on Docker Model Runner (named by its `ai/<repo>` catalog tag) and on vLLM (Docker) (named by hub repository, or by container slug after a Worker restart with no size reported)
- **THEN** the surface shows one model entry for them with a present chip per backend, and no second entry for the other runner stands beside it

#### Scenario: An instance of unknown residency chips as present, not as a backend state

- **WHEN** a folded instance's lifecycle state is unknown (for example a catalogue-only backend that reports no residency)
- **THEN** its chip names the backend as present without presenting "unknown" as the backend's state, and the entry's primary instance prefers a loaded or otherwise known-state sibling where one exists

#### Scenario: A sizeless instance still sizes its fit from its sibling

- **WHEN** the chosen backend's instance reports no weights size (a Docker-backed instance listed container-derived by slug after a Worker restart) but a folded sibling serving the same weights reports one
- **THEN** the pop-up's fit meter sizes from the sibling's facts and draws its VRAM bar for the chosen backend, instead of showing no bar at all

### Requirement: Operation lifecycle is shown in place, outcomes arrive as notifications

Queueing SHALL show in place — the model row's lifecycle state, plus an in-flight operation row only where it carries progress no model row shows — and SHALL NOT toast. Terminal pull/load/unload/remove/start/stop/install/uninstall/relocate outcomes SHALL arrive as notifications; quiet kinds SHALL NOT notify. Failures show on their model row (code, captured engine output, install retry where they apply), never as a separate operation box; a failure with no model row stays as an operation row.

#### Scenario: A queued load shows in place, silently

- **WHEN** the owner confirms a load and the command queues on the Worker
- **THEN** the model row shows the load starting and no queued confirmation toast appears; the terminal outcome arrives as a notification

#### Scenario: A failed load with engine output stays actionable on the panel

- **WHEN** a load fails and the Worker captured engine output for it
- **THEN** the model row keeps the failure with its View engine output action (and any install retry where one applies), beside the notification that announces it — never a separate operation box

#### Scenario: A duplicated failure shows once

- **WHEN** a load or start fails for a model that has a row
- **THEN** the failure's code and any engine output show on that model row and the notification announces the outcome, with no second operation box repeating it

#### Scenario: A container that dies silently still explains itself

- **WHEN** a Docker-backed start fails because the container never became healthy and its logs are empty (killed before printing, or still downloading at the deadline)
- **THEN** the failure's engine-output excerpt carries an honest fallback line naming that outcome, instead of the generic claim that no engine output was captured

#### Scenario: A container whose traceback is on stderr shows that traceback

- **WHEN** a Docker-backed start fails because the container exited during startup and its output (for example a Python engine's traceback, which the engine prints to stderr) is on the container's stderr rather than stdout
- **THEN** the failure's excerpt carries that stderr tail under the unchanged fixed code — the silent-death fallback appears only when the container truly printed nothing on either stream

#### Scenario: A chained engine failure shows the root cause, not only the wrapper

- **WHEN** a Docker-backed engine's startup logs contain a subprocess's root-cause traceback followed by the parent process's wrapper chain (for example "Engine core initialization failed. See root cause above"), and the combined tail exceeds the excerpt bound
- **THEN** the excerpt carries the first exception line and its following context together with the final wrapper lines, within the same line and character bounds, instead of only the wrapper's trailing frames

#### Scenario: A KV-space refusal names the context that fits

- **WHEN** a failed load's captured engine output is the KV-cache-space refusal carrying vLLM's estimated maximum model length for the available cache memory
- **THEN** the model row's guidance names that length as the context to set in the load settings (with the trade-off against a larger cache pool), instead of leaving the owner to extract the number from the traceback

#### Scenario: An extensible-cache zero-block refusal names the classic-cache remedy

- **WHEN** a failed load's captured engine output is vLLM's extensible KV cache refusal that no memory remains for cache blocks after warmup (its fixed safety margin alone exceeds the headroom beside the model, at any utilization)
- **THEN** the failure guidance names that cause in plain words and the remedy — turning on the Disable extensible KV cache switch under Advanced Options, which sizes KV the classic way from what the budget leaves — quoting the engine's own suggested KV size when its usage line is in the excerpt; loads whose output carries no such refusal show no such guidance

### Requirement: Backend install and configuration happen in pop-ups

Backends SHALL be managed from a Backends button beside Pull model; each row SHALL carry one status and an overflow menu holding Default loads…, Install… where installable, and Uninstall… where the backend can remove its own install — a declaration row targeting that declaration. Rows SHALL show status and compact facts only, with exact owner steps only inside the pop-ups. Neither pop-up SHALL run anything alone, and uninstall SHALL run only through its own signed command after confirmation.

#### Scenario: Backend defaults saved from the pop-up

- **WHEN** the owner opens Default loads… for a backend, sets a store root and resident budget, and confirms
- **THEN** the engine-level profile is saved and queued as desired configuration exactly as an inline edit saved it before, and the running backend is unchanged until its next restart

#### Scenario: An unavailable backend's steps are not truncated on its row

- **WHEN** a backend is unavailable for a reason carrying exact owner steps (such as enabling Docker Model Runner host access, or a sudo-rejected Docker socket)
- **THEN** its Backends row names only that reason in its facts line, and the exact steps are readable unwrapped in its Install… or Default loads… pop-up

#### Scenario: Install pop-up explains the remainder before anything runs

- **WHEN** the owner opens Install… for a backend whose remaining setup is an owner step (such as enabling Docker Model Runner host access)
- **THEN** the pop-up names that exact step before any command is queued, and queueing the install still installs nothing privileged implicitly

#### Scenario: Uninstall removes only the engine's own install

- **WHEN** the owner confirms Uninstall… for a Docker-backed backend
- **THEN** the Worker's signed uninstall removes that engine's runtime image (or its user-space binary), downloads and removes no model weights, and instructions-only backends report the step unsupported instead of pretending; for a custom-image declaration the signed uninstall names that declaration and removes its container and image (a preset additionally removes its cached weights — see the preset-deletion requirement below)

### Requirement: Each custom image declaration is its own backend

Custom-image declarations SHALL appear in the Backends list as individual backend rows — one per declaration, named by its label or id with its image — not as one generic row standing for all of them, and a declaration's Install…/Default loads… SHALL target that declaration.

#### Scenario: Each custom image declaration is its own backend row

- **WHEN** a Worker reports several custom-image declarations (a pulled preset, an owner-configured image, and a preset not yet pulled)
- **THEN** the Backends list shows one row per declaration named by its label or id with its image and state (not pulled for the preset), Install… on a row pulls only that declaration's image, and Default loads… opens that declaration's configuration

#### Scenario: A pulled preset's backend row can uninstall the preset

- **WHEN** a preset's image is on the Worker, so its row carries model state rather than "Not pulled"
- **THEN** the row's overflow menu offers Uninstall… targeting the preset declaration, while a not-yet-pulled preset's row offers no Uninstall… because nothing of it is installed to remove

### Requirement: A pulled preset can be deleted, not just stopped

A pulled preset SHALL be deletable end to end: confirming Uninstall… on its backend row or model row (replacing container-only Remove… there) queues a signed uninstall naming the preset, removing its container, resolved image, and the weights it downloaded into the Worker's shared Hugging Face cache. The model leaves the catalogue and the preset reads "Not pulled" again, recipe untouched; other cache entries, shared weights, and an operator override's weights stay.

#### Scenario: Uninstalling Unlimited-OCR deletes its container, image, and weights

- **WHEN** the owner confirms Uninstall… for the pulled Unlimited-OCR preset on a Worker
- **THEN** the signed uninstall (engine `custom-image`, the preset's declaration id) stops and removes its `radium-custom-` container if one exists, removes the preset's image (the host's resolved variant image when the preset carries one), and deletes `models--baidu--Unlimited-OCR` (and its lock entry) from the Worker's `hf-cache/hub` under its state directory, and the next report no longer lists the model — the preset is only a pull option again

#### Scenario: Deletion is idempotent and honest about failure

- **WHEN** part of a preset is already gone (no container, or the image was never pulled under this account) or a later step fails (Docker unavailable, the image refusing removal, the cache entry not deletable)
- **THEN** an already-absent container or image counts as deleted rather than failing the uninstall, while a real failure reports its fixed code with the preset still listed exactly as far as it was actually removed, and re-running the uninstall finishes the remainder

#### Scenario: Shared or overridden weights are not the preset's to delete

- **WHEN** another custom declaration on the same Worker serves the same model reference, or the declaration carrying the preset's id now names a different (operator) image
- **THEN** uninstall still removes the container and the declared image, but the cached weights stay on the machine for the declaration that still uses them

#### Scenario: The preset model row uninstalls instead of resurrecting

- **WHEN** the owner opens the overflow menu of a pulled preset's model row
- **THEN** its destructive action is Uninstall… (naming the preset and its image in the confirmation, with the weights consequence stated), never a container-only Remove… after which the model would immediately reappear unloaded because its image is still present

#### Scenario: An on-host agent deletes a preset through the CLI

- **WHEN** an agent on the Worker machine runs the host-local CLI's uninstall for the `custom-image` engine naming the preset
- **THEN** the same container, image, and cached-weights deletion runs with the invoker's own host privileges and no server involved, and the next Worker report no longer lists the preset model

### Requirement: Loading a model is configured and fit-checked before it queues

The Load action SHALL open a load wizard before queueing any load: a Configure step (context bounded by the trained maximum, beyond it only as labelled experimental; KV dtype and GPU distribution where applied; saved settings prefilled; secondary knobs under Advanced Options), then a Review step naming the choices, the live fit, its VRAM meter, and the estimate breakdown. Both steps SHALL show that meter and breakdown on every engine. Confirming saves first and queues only on save success.

#### Scenario: A bigger context flips the load fit before anything loads

- **WHEN** the owner raises the context in the load dialog until the estimate exceeds the selected GPU's VRAM
- **THEN** the dialog names the spill or shortfall at that context before Load is confirmed, and no load has queued yet

#### Scenario: Distribution across two GPUs makes a model fit

- **WHEN** a model's estimate exceeds one reported GPU's VRAM but fits two GPUs under tensor parallelism
- **THEN** selecting both GPUs with tensor parallel shows the combined fit and the estimated per-GPU share, and confirming loads with that distribution in the saved profile

#### Scenario: A failed save queues no load

- **WHEN** saving the load dialog's profile is refused (for example an invalid field the engine schema rejects)
- **THEN** the refusal is shown in the dialog naming the field, and no load command follows it

#### Scenario: Enabling custom code asks first

- **WHEN** the owner turns on trust remote code for a vLLM (Docker) model in the load dialog
- **THEN** a confirmation names the danger plainly — the repository's own Python code will run inside the engine container on that Worker — before anything is saved or queued, and cancelling leaves the choice off; turning it back off needs no confirmation

#### Scenario: Advanced Options start collapsed

- **WHEN** the owner opens the load or configure dialog for a model
- **THEN** the context control where the engine has one, KV dtype and distribution where applied, and the fit meter with its breakdown are visible without expanding anything — including on an engine with no context knob, whose fit sizes at its served or trained-maximum context and says so — and residency and launch-flag knobs appear only after expanding Advanced Options

#### Scenario: Review keeps the VRAM bar for a weights-only estimate

- **WHEN** the owner loads a safetensors or GGUF model on an engine reporting weights but no KV evidence (for example a Docker Model Runner model pulled outside Radium), so the estimate is a weights-only lower bound
- **THEN** both wizard steps show a banded meter of that lower bound against the selected VRAM labelled as at least that share, the breakdown names it weights-only with the KV size unknown, and the headline's fits, spill, or shortfall wording matches the bar

#### Scenario: Review precedes the load, saved settings prefilled

- **WHEN** the owner opens Load for a model with a saved profile
- **THEN** the Configure step starts from those saved values, the Review step names them with the fit and its VRAM meter before anything queues, and going Back preserves the edits

### Requirement: Multi-GPU distribution is a validated profile choice with per-device evidence

Worker reports SHALL carry bounded per-GPU device figures beside aggregate VRAM, degrading to aggregate or unknown when devices cannot be enumerated. The vLLM profile SHALL accept validated tensor-parallel size, pipeline-parallel size, and GPU-memory utilization, passed as launch flags; unset launches single-GPU as before. Fit uses the selected devices' summed VRAM, tensor shares labelled estimates, pipeline splits labelled uneven.

#### Scenario: Tensor parallel size reaches the launch

- **WHEN** a vLLM model is started with a saved tensor-parallel size of 2 on a two-GPU Worker
- **THEN** the container launch carries the tensor-parallel flag for 2 and exposes both GPUs, and the reported endpoint still names the model's effective context

#### Scenario: No devices enumerated, no invented split

- **WHEN** a Worker reports aggregate VRAM but no per-device figures
- **THEN** the load dialog offers a manual GPU count without per-device names or bars, and its fit text says the per-GPU figures are unknown

### Requirement: Failures are described in plain language, with the code secondary

Every fixed local-AI error code the surface shows SHALL carry a plain-language title saying what happened and a next step, with the raw code secondary. The generic failure code SHALL say the Worker returned no more specific reason, that engine output stays on the machine, and name a retry or inspection step. Unavailable-backend reasons SHALL likewise be shown in words, never as raw enum values alone.

#### Scenario: The generic failure code is a sentence, not a token

- **WHEN** a model or operation fails with the generic local-AI failure code
- **THEN** the surface shows what that means (the engine failed without a more specific reason from the Worker, whose output stays on that machine) and the next step, with the raw code secondary

#### Scenario: Disk-full and gated failures name their remedy

- **WHEN** a pull fails for disk space, or a resolution needs a gated repository's access
- **THEN** the surface says to free space on the Worker (or choose another store root), respectively to provide the machine-local Hugging Face credential on that Worker — in words, before any raw code

#### Scenario: A sudo failure carries its install action

- **WHEN** a model or operation fails needing sudo on a backend that can be installed
- **THEN** the error shows its title and an Install-with-password button, and the description and exact steps live inside the install pop-up that button opens — not as a paragraph the owner must hunt past

### Requirement: Pulling a model is a wizard

The pull flow SHALL be a wizard: a Model step first asking preset or custom model, expanding the chosen path inline (preset options, or a reference with its resolution); a Configure step (variant, context, backend, store root — or the preset's facts); a Workers step near the end selecting one or more online Workers; and a Review step. Confirming SHALL queue the pull — or the preset image's pull — to every selected Worker, with per-Worker preflight verdicts shown first for custom pulls.

#### Scenario: Review shows the verdict before a byte downloads

- **WHEN** the owner reaches Review with a resolved variant and context whose verdict is insufficient for a selected Worker
- **THEN** that Worker's verdict and the pull-anyway confirmation are shown there, and no pull has queued yet

#### Scenario: The Model step asks preset or custom first

- **WHEN** the owner opens the pull wizard
- **THEN** two options are offered unexpanded — use a preset, or pull a custom model — and choosing one expands only its path (preset options, or the reference field with resolution)

#### Scenario: A preset is chosen in the Model step

- **WHEN** the owner picks a preset in the expanded preset path and confirms at Review
- **THEN** that preset image's pull queues to every selected Worker and the preset model appears in the catalogue only once the image is present

#### Scenario: Several Workers pull the same model

- **WHEN** the owner selects two Workers in the Workers step and confirms at Review
- **THEN** the pull queues to both Workers, each with its own preflight verdict shown at Review, and resolution previewed against the first selected Worker

### Requirement: Reported state is bounded, fresh-dated, and stops on revocation

Worker local-AI reports SHALL be bounded (engine list, model list with sizes and states, effective tuning, endpoint descriptors, fixed error codes — never prompts, completions, engine logs beyond bounded excerpts, credentials, or full process command lines), SHALL carry the time they were observed, and the server SHALL present stale state as last-reported when a Worker is offline. Revoking a Worker SHALL refuse its further reports and commands exactly as revocation refuses tasks.

#### Scenario: Offline Worker's models are last-reported, not live

- **WHEN** a Worker disconnects with models reported loaded
- **THEN** the owner's view shows that state with its observed-at time and marks it stale rather than presenting the models as currently serving

#### Scenario: Revoked Worker cannot report or act

- **WHEN** a Worker is revoked and later submits a local-AI report or tries to claim a queued command
- **THEN** both are refused and no engine action results

#### Scenario: Panel Refresh queues for offline Workers too

- **WHEN** the owner clicks Refresh while some or all enrolled Workers are offline
- **THEN** the click still queues a signed refresh for every enrolled (non-revoked) Worker — online Workers re-scan now, offline Workers claim theirs on reconnect — instead of the button dying/disabling the moment no Worker is online; the button disables only when no enrolled Worker remains to queue for

### Requirement: Every backend can run in Docker; Ollama and Hipfire also run as binaries

Each local-AI backend SHALL be runnable on a Worker through Docker, with Ollama and Hipfire selecting Docker mode by profile. Ollama and Hipfire SHALL also remain runnable as host binaries, the default when no mode is configured. Switching modes SHALL NOT migrate or delete the other mode's stored models.

#### Scenario: Ollama runs from its official image

- **WHEN** the owner sets Ollama's run mode to Docker on a Worker with Docker and queues a load
- **THEN** Radium starts one loopback-published `radium-ollama` container from the official Ollama image (the ROCm variant on detected AMD hardware), persists models in its volume or the configured store root, and loads the model through the same HTTP API as binary mode

#### Scenario: Hipfire runs from its published image

- **WHEN** the owner sets Hipfire's run mode to Docker on an AMD Worker with Docker and queues a pull or load
- **THEN** Radium starts one loopback-published `radium-hipfire` container with the ROCm device passthrough its container requires, pulls models inside the container, and serves them through the same HTTP API as binary mode

#### Scenario: Binary mode is unchanged when no mode is configured

- **WHEN** an Ollama or Hipfire profile carries no run mode
- **THEN** the engine behaves exactly as before: external service or host binary detection, owned serve child on start, user-space Ollama install, instructions-only Hipfire install

#### Scenario: Pull to a backend that cannot serve the format refuses before downloading

- **WHEN** the owner queues a pull of a GGUF reference to Hipfire (whose formats are its registry MQ models only)
- **THEN** the Worker refuses with `LOCAL_AI_UNSUPPORTED` naming the format before any download or engine exec, and a Hipfire pull the registry itself refuses as an unknown model reports the same unsupported outcome with the engine's own words, never a download failure

#### Scenario: Docker present but nothing pulled reads unavailable, not available

- **WHEN** a Worker has Docker but no Ollama/Hipfire/vLLM image pulled, no such container, no binary, and no running service
- **THEN** each of those engines reports unavailable (not installed) with Install… offered to pull its image, never available on Docker's say-so alone

#### Scenario: Install asks Docker or Binary

- **WHEN** the owner opens Install… for Ollama or Hipfire
- **THEN** the pop-up asks Docker or Binary (defaulting to the saved run mode), the chosen mode installs, and a changed choice is saved as the engine default first so later loads and uninstalls follow it

#### Scenario: Stopping a Docker-mode engine stops its container, never its models

- **WHEN** the owner stops an Ollama or Hipfire engine running in Docker mode, or uninstalls its Docker install
- **THEN** the container stops (and on uninstall is removed with its image), while the model volume or bind-mounted store root and its weights remain untouched

### Requirement: Custom engines are grouped under available/unavailable accordions in Backends

The Backends pop-up SHALL list standard engine rows flat, and SHALL place custom-image entries under two accordions per Worker — one for customs whose backend the Worker reports available, one for customs it reports unavailable — each accordion rendered only when its group contains at least one entry. Accordion contents SHALL be the same backend rows with the same actions as the flat list.

#### Scenario: Both custom groups exist

- **WHEN** a Worker's report carries custom-image entries and the custom-image backend is available on one Worker but not another
- **THEN** each Worker's pop-up section shows only the accordion(s) for groups that exist there, titled with the group name and entry count, collapsed until the owner expands them

#### Scenario: No customs, no accordions

- **WHEN** a Worker reports no custom-image entries at all
- **THEN** its Backends section shows the standard engine rows only, with no empty accordion headings

#### Scenario: Actions inside an accordion work as before

- **WHEN** the owner expands a custom group and chooses Install…, Default loads…, or Uninstall… on a row inside it
- **THEN** the same pop-up opens and the same signed command queues as when that row stood in the flat list
