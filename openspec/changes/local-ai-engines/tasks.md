## 1. Standalone package (`packages/local-ai`)

- [x] 1.1 Scaffold the workspace package (dual-purpose library + host-local CLI) with the harmonized engine interface in contracts (`packages/contracts/src/local-ai/`): engine ids, capability kinds, lifecycle states, fixed error codes, tuning profile schemas per engine
- [x] 1.2 Implement the Docker Model Runner adapter against its native management endpoints and OpenAI-compatible descriptor, with loopback-only targeting and unavailable-reason codes
- [x] 1.3 Implement the native vLLM Docker adapter (image pull/run/stop via argv-array `docker` invocations, loopback port publishing, health checks, profile-driven GPU/context flags) and a stub-`docker` test harness capturing argv
- [x] 1.4 Implement the Ollama adapter (HTTP list/show/pull/delete; owned `ollama serve` child only when the binary exists and nothing listens) and the Hipfire adapter (owned daemon child, CLI pull/list/stop, loopback default, ROCm-unsuitable fixed codes)
- [x] 1.5 Implement custom-image declarations (machine-local config: image, argv, loopback port, health endpoint, capability kinds, env var names without values) on the shared Docker path, with no OpenAI-shape assumption
- [x] 1.6 Prove adapter behavior with stub HTTP servers and the stub Docker binary — detection matrix, pull/remove failure isolation for running models, load/unload mapping per engine (native unload, stop-mapped, or honestly unsupported), restart-mid-pull honesty — with no GPU or Docker required; real DMR/vLLM-ROCm/Ollama/Hipfire runs are recorded as separate owner-hardware checks
- [x] 1.7 Implement model references and resolution: `hf.co`/full-URL/revision/file forms, engine-native tags, gated/private detection with machine-local HF auth only, candidate variants (quantizations/files) with byte sizes, and format/architecture evidence — resolution downloads no weights
- [x] 1.8 Implement quantization-variant selection as part of the reference (GGUF file, AWQ/GPTQ/FP8 repo, engine tag): pulls fetch only the chosen variant, missing variants refuse without substitution, variants coexist until removed, and no adapter claims in-place requantization
- [x] 1.9 Implement the preflight verdict (serving engine from the capability matrix incl. not-installed engines, storage cost, footprint band with labelled unknowns, VRAM→RAM spill, combined-memory and disk sufficiency enums) from the resolved reference, target-root free space, and the machine-metrics snapshot when available (degrading to `unknown` hardware, never blocking pulls)
- [x] 1.10 Implement store roots per engine (detect/report root + bytes used; DMR-managed reported-not-relocatable; Ollama/Hipfire dirs; vLLM/custom weights dir bind-mounted), owner-set roots for future pulls with space validation, staged `incomplete/` downloads promoted atomically, and the explicit relocate command (stop → move → verify via engine listing → roll back on failure)
- [x] 1.11 Implement the digest index and local import: index weights across readable engine stores by content digest (engine-exposed digests first, hashing only loose files), turn pulls whose variant already exists on-machine into imports (DMR packaging, Ollama create-from-file, vLLM/custom bind-mount, Hipfire only on byte-identity), measure and report added bytes per engine, enforce cross-filesystem copy accounting in preflight, and make Radium-mediated removal drop references without deleting still-referenced bytes
- [x] 1.12 Make preflight context-aware: trained-maximum extraction from config/GGUF metadata, KV-cache sizing at the chosen context + KV dtype (formula where config evidence allows, labelled band otherwise), beyond-trained choices gated behind the experimental acknowledgement, and verdicts recomputed per context choice
- [x] 1.13 Implement residency policies and reconciliation: per-model pinned/on-demand/idle-TTL plus a per-engine resident budget with LRU eviction of idle non-pinned models (busy-or-unknown treated as busy), applied via engine-native mechanisms or reported unsupported, with every automatic load/unload/eviction visible in reported state

## 2. Worker integration (`packages/worker/src/local-ai/`)

- [x] 2.1 Add the `local-ai` downlink notice handling: re-read queued commands on notice/`sync`/periodic re-read, claim atomically, verify the owner signature before any engine action, refuse unsigned/replayed/stale commands with no action taken
- [x] 2.2 Run the package under the Worker's lifecycle: owned engine child processes stop on shutdown, detection runs on connect and after definition-relevant changes, and a restart never auto-resumes an in-flight pull/start
- [x] 2.3 Build and send bounded machine-authenticated reports (engines with versions/reasons, models with capabilities/sizes/states/store locations, effective tuning, endpoint descriptors, observed-at) — no prompts, logs beyond bounded excerpts, secrets, or full command lines — and keep reporting failure non-fatal to tasks/ACP
- [x] 2.4 Wire reference resolution and preflight as Worker-local operations behind the signed command channel (run on the Worker against the reference host, results reported as bounded verdict state; HF tokens read only from machine-local config and never accepted from the server)

## 3. Server (`packages/agent-runtime/src/workers/`, contracts, migration)

- [x] 3.1 Add the schema fragment (`local_ai_commands`, latest-state per worker, tuning profiles per worker/engine/model), re-export it from the server schema index, and generate the migration with `db:generate`
- [x] 3.2 Add owner-only procedures to queue pull/load/unload/remove/start/stop/retune/configure/relocate commands as signed sealed payloads (payload erased on claim), save validated tuning profiles incl. store roots, and read reported state with honest staleness; members and non-owners are refused, and every mutation notifies via the `local-ai` downlink notice after commit
- [x] 3.3 Add the `workerProcedure` claim/result/report endpoints so revocation refuses the next call, claimed commands cannot replay, and terminal results carry fixed error codes only

## 4. Gateway registration (`packages/gateway`, web settings surface)

- [x] 4.1 Let the owner register a reported local endpoint as an ordinary OpenAI-compatible provider with explicit zero pricing and engine-reported upstream model ids, governed by the one routable-set definition; nothing auto-registers on pull
- [x] 4.2 Add the owner settings surface for Workers → Local AI (engine availability reasons, model catalogue with capabilities and store locations, load/unload/remove actions, tuning forms per engine schema, bind opt-in warning, one-click provider registration) following the interface-design spec, with capabilities the Gateway cannot route shown as catalogue-only, never as chat models
- [x] 4.3 Add the pull flow: paste a Hugging Face/engine reference, pick a quantization variant (with sizes) and a context length (bounded by the trained maximum, experimental beyond it), see the preflight verdict recomputed per context (serving engine, storage cost, VRAM-spill/RAM sufficiency, labelled unknowns) and the target store root before queueing, and confirm against an insufficient verdict only explicitly; when the digest already exists on the machine, offer local import from that copy (naming added bytes) instead of a download
- [x] 4.4 Surface residency controls (pinned/on-demand/idle TTL, per-engine resident budget) and same-digest multi-Worker registration (one model, one offer per Worker with its effective context, drift shown when a profile's context changes); feed reported-loaded state into the Gateway pick as a within-tier preference beside the existing strategy/affinity/cooldown machinery (no new balancer), with stale reports decaying to neutral

## 5. Verification

- [x] 5.1 Run the new package and Worker unit suites (stub engines/Docker, signature/claim/replay, report bounding, reference-resolution and preflight fixtures incl. the too-big-for-VRAM-plus-RAM verdict and context-size flips at 8k vs 128k, store-root staging/relocate-rollback, digest-index import incl. same-name-different-digest refusal, shared-reference deletion, forced cross-filesystem copy accounting, residency TTL/eviction incl. pinned-and-busy protection) plus focused server tests for queue/report/registration seams and the loaded-preference pick (equal tiers, explicit pins untouched, dead endpoint cooldown/failover)
- [x] 5.2 Prove the preserved-behavior suites stay green: Gateway routable-set/usage, worker tasks/presence, ACP signed/commands, and Worker startup checks; add the fake-engine pull→report→register→completion case asserting one zero-cost usage row per completion
- [x] 5.3 Run `bun run typecheck`, targeted lint/format on touched paths, and `openspec validate --all --strict`; document in `docs/deployment.md` the loopback-reachability limit for remote servers, the explicit non-loopback opt-in warning, and that real GPU/ROCm verification remains an owner-hardware check

## 6. Zero-effort installs, presets, per-model config (amendment)

- [x] 6.1 Fix the Docker Model Runner mapping to the real native payload: model identity from the first tag (digest reported separately, never as the id), size/format/architecture/quantization parsed from `config` (including its human-readable size string), with the stub fixture rewritten to the real shape and load/unload/remove addressing the tag
- [x] 6.2 Add per-model estimate facts end to end: KV evidence on the harmonized model info and wire report, manager capture of resolution facts at pull, Worker machine-local persistence of facts keyed by (engine, modelId) merged into reports across restarts, and a web footprint estimator mirroring the preflight formula (pinned by tests on both sides) for live recomputation
- [x] 6.3 Wire production hardware into preflight and reports: share the machine-metrics GPU/memory collectors into the manager's hardware seam at Worker startup, carry VRAM/RAM figures in the snapshot and report, and show them beside the estimate instead of permanent unknown-hardware
- [x] 6.4 Add the signed `install` command (contracts kind + payload with an optional ephemeral sudo password, DB kind check migration, server pass-through): adapter `install` operations for user-space Ollama and Docker image pulls (vLLM honoring its profile/preset image, custom images, presets), a Worker-host privileged runner feeding the password only on process stdin (never argv/log/report/store), and instructions-only outcomes for Docker itself, DMR's host audience, and Hipfire, with stub-process tests proving the password never reaches argv or output
- [x] 6.5 Add the preset registry in `packages/local-ai` (declaration plus GPU flags, mounts, container/host ports, argv `{model}`/`{context}` substitution, estimate evidence), merge presets under machine-local/profile declarations in the custom adapter, ship Unlimited-OCR (`vllm/vllm-openai:unlimited-ocr`, OCR capability, required logits-processor/remote-code flags) as the first entry with an argv-rendering test, and remove the custom-declaration form from the settings UI
- [x] 6.6 Grow the host-local CLI to manager operations (install/resolve/preflight/pull/start/stop/remove/list/detect) with bounded JSON output and no sudo prompt, so an on-host agent can run a preset end to end and the result shows in the Worker report
- [x] 6.7 Replace the tune dialogs with inline per-model configuration (only fields the model's engine actually applies — including making Ollama's context effective via its load options and vLLM's extra launch arguments — context bounded by the trained maximum with the live estimate, residency, and a compact engine-defaults section), add Install affordances with the optional-sudo prompt and per-engine instruction hints, show DMR models by tag with a trimmed description line, drop the recent-commands list and the pull dialog's manual Resolve/Check-fit steps (auto-resolve and auto-preflight as choices settle), and keep one-click registration unchanged
- [x] 6.8 Verify: focused suites for the new mapping/preset/install/facts/CLI/Web-estimator behavior plus preserved Gateway/Worker/ACP suites, `bun run typecheck`, targeted lint/format, `openspec validate --all --strict`, and update `docs/deployment.md` plus the package/Worker READMEs for installs, the sudo prompt, presets, and the CLI agent surface (real GPU/Docker runs remain owner-hardware checks, reported as such)

## 7. Minimalist load/concurrency visibility (amendment)

- [x] 7.1 Report serving load where engines expose it: shared Prometheus request-gauge parsing (colon/underscore spellings, series summed), vLLM adapter polls `/metrics` for loaded models and records configured `maxNumSeqs`, custom declarations gain an optional metrics path (preset carries `/metrics`), and active/waiting/max-concurrent ride the harmonized model info and wire report — absent (never zero-filled) on engines without load reporting
- [x] 7.2 Add one banded-meter component in the machine-metrics visual language (shared 80/90% bands, Signal tokens, idle while stale, text always paired) and use it for worker VRAM pressure (sum of loaded models' estimates at effective contexts, spill/shortfall named in text) and per-engine resident-budget pressure
- [x] 7.3 Make model rows minimalist and cue-led: one status, one muted facts line, a per-model VRAM-share meter, coloured problem cues only when a problem exists (spill, exceedance, waiting requests, running at capacity, drift, failure), a concurrency line for loaded models (running/waiting/capacity where reported), and capability noise reduced to a single tag only when not plain chat
- [x] 7.4 Make configuration interactive against those meters: the context slider drives the VRAM meter live, `maxNumSeqs` gets a slider with a slot preview and the current running/waiting cue, and every meter keeps its text label so colour is never the only channel
- [x] 7.5 Verify: gauge-parser and adapter tests (metrics-on/off, summed series), web helper/component-adjacent tests, preserved suites, root typecheck, web build, targeted lint/format, and `openspec validate --all --strict` (real engine metrics remain owner-hardware checks)

## 8. Model-focused surface, load dialog, multi-GPU (amendment)

- [x] 8.1 Contracts and package types: vLLM profile gains validated `tensorParallelSize`/`pipelineParallelSize`/`gpuMemoryUtilization`; engine reports gain the servable `formats` list; hardware reports gain bounded per-GPU `devices` (contracts schemas plus the standalone package mirrors)
- [x] 8.2 Manager merges capability-matrix formats into detections and carries devices in snapshots; vLLM adapter passes tensor/pipeline/memory-utilization flags and widens GPU exposure for distributions, with argv tests proving unset fields launch unchanged
- [x] 8.3 Worker fills per-device hardware from the metrics GPU collector, maps formats/devices into bounded reports, and translates the new profile fields, with report/host tests updated
- [x] 8.4 Web helpers: plain-language descriptions for every fixed error code and unavailable reason, per-model backend chip computation (presence by digest, availability, format compatibility, honest unknowns), and selected-GPU load-fit arithmetic (combined fit, tensor per-GPU share, spill/shortfall), each pinned by tests
- [x] 8.5 Refactor the model-config form: primary fields (context, KV dtype, distribution, live fit against selected GPUs) above a collapsed Advanced Options section (memory utilization, concurrency, residency, device, image, flags, extra args, keep-alive), with submit-mode plumbing for save-only vs save-then-load
- [x] 8.6 Add the Load/Configure dialog (save-then-load ordering, failed save queues no load) and the backend Configure… dialog; extend the install dialog with reported facts and exact remaining steps
- [x] 8.7 Rebuild the settings panel model-first: compact backends strip with Install…/Configure… pop-ups, flat name-sorted model rows with backend chips and described errors, Load opening the dialog (unload stays one-click); pull-dialog alerts use the described errors and humanized verdict evidence
- [x] 8.8 Verify: focused suites (contracts-driven package/worker/web helpers), preserved Gateway/Worker suites, root typecheck, web build and tests, targeted lint/format, and `openspec validate --all --strict` (real multi-GPU launches remain owner-hardware checks)

## 9. Backends button, supporting-only chips, presets as pull options (amendment)

- [x] 9.1 Contracts: bounded `presets` list on the local-AI report (id, label, description, image, capabilities); package snapshot carries the preset registry and the custom adapter lists a preset model only once its image is present (docker inspect), its container exists, or this session started it — with stub-docker tests for hidden-until-pulled and shown-after-pull
- [x] 9.2 Worker report maps snapshot presets into the bounded wire shape
- [x] 9.3 Web: Backends button beside Pull model opening a per-Worker backend list dialog (Install…/Configure… pop-ups per backend); backends strip removed from the Worker group
- [x] 9.4 Web: model chips only for backends that can serve the model (present, format-compatible available, or format-compatible missing with reason); pull dialog offers presets for the selected Worker and queues exactly that preset image's install on choice
- [x] 9.5 Verify: focused suites plus preserved suites, root typecheck, web build/tests, targeted lint/format, `openspec validate --all --strict`

## 10. Backend overflow menu + uninstall, pull/load wizards (amendment)

- [x] 10.1 Signed `uninstall` command end to end: contracts kind/payload, DB kind check + generated migration, package types/adapters (Docker image removal, Ollama user-space removal, unsupported elsewhere), manager operation, Worker host mapping — with stub tests proving only the engine's own install is removed
- [x] 10.2 Backend rows de-bloated: single status (no duplicate Tag), hint folded into the facts line, one overflow menu holding Configure…/Install…/Uninstall… (confirm pop-up for uninstall, weights untouched)
- [x] 10.3 Load dialog becomes a two-step wizard (Configure with saved settings prefilled and reused → Review naming the draft choices and fit; save still gates the queued load, Back preserves edits)
- [x] 10.4 Pull dialog becomes a three-step wizard (Model with presets → Configure → Review with the preflight verdict and pull-anyway gate; Continue disabled until each step is valid)
- [x] 10.5 Verify: focused suites plus preserved suites, root typecheck, web build/tests, targeted lint/format, `openspec validate --all --strict`

## 11. Pull wizard: source choice first, workers last (multi-select) (amendment)

- [x] 11.1 Restructure the pull wizard: Model step asks preset vs custom with inline expansion (preset options, or reference + resolution), resolution previewed against the first selected (else first online) Worker
- [x] 11.2 Workers step near the end with multi-select of online Workers; per-Worker preflight verdicts queued and shown at Review; confirming queues one pull (or preset install) per selected Worker with partial failures reported
- [x] 11.3 Verify: web tests/build, targeted lint/format, typecheck, `openspec validate --all --strict`

## 12. Sudo password lifecycle audit (amendment)

- [x] 12.1 Worker host: build the privileged runner in a block scope and delete `sudoPassword` from the verified payload immediately, leaving the runner closure as the only holder until the command ends
- [x] 12.2 Surface: sudo-required failures on model/operation rows append that backend's exact owner instructions inline; install pop-up copy names both paths (do it yourself from the listed steps, or enter the password here to run them once)
- [x] 12.3 Verify: existing ephemeral-password host tests stay green (runner present, no password text in requests/reports/receipts; no password → no runner), web build/tests, targeted lint/format, `openspec validate --all --strict`

## 13. Sudo offering only where usable (amendment)

- [x] 13.1 Install pop-up offers the sudo password only where a privileged step can actually run (Docker-backed installs, DMR with Docker missing); elsewhere it says plainly that no password is needed/used — and the password is passed untrimmed (whitespace-only still counts as none)
- [x] 13.2 Sudo-required descriptions name the wrong-password / may-not-sudo possibility alongside the no-password path
- [x] 13.3 Verify: web tests/build, targeted lint/format, `openspec validate --all --strict`

## 14. Install action on the error message (amendment)

- [x] 14.1 Sudo-required (and engine-unavailable on installable backends) errors on model/operation rows carry an Install button opening the existing install pop-up; the long description/steps stay inside that pop-up, inline text shrinks to title plus button (hint text remains only when no pop-up can open)
- [x] 14.2 Verify: web build/tests, targeted lint/format, `openspec validate --all --strict`

## 15. Docker socket permission-denied is sudo access, not missing Docker (amendment)

- [x] 15.1 Detection: the Docker runner distinguishes permission-denied daemon-socket output from missing/unreachable Docker; adapters report the distinct `docker-permission-denied` reason (contracts enum + local types), and Docker operations refused for socket permission surface `LOCAL_AI_SUDO_REQUIRED`
- [x] 15.2 Install: for Docker-backed backends, use the supplied password for Docker commands only when the socket refuses the Worker; without usable sudo, report the sudo outcome and show how to authorize Docker access
- [x] 15.3 Verify: local-ai detection/install tests (permission-denied reason, group grant + privileged pull argv, no-password sudo outcome), web label/hint tests, typechecks, targeted lint/format, `openspec validate --all --strict`

## 16. Clear fixed failures; custom declarations as individual backends (amendment)

- [x] 16.1 Manager: a succeeded operation clears superseded failed operation reports (same kind + target; engine-wide success also clears that engine's sudo/unavailable failures), with a regression test (failed install then successful retry leaves no failure)
- [x] 16.2 Backends surface: one named row per custom-image declaration (reported declarations with model state + not-yet-pulled presets), Install…/Configure… targeted by declaration id with the declaration's name in the pop-ups; the generic Custom image row remains only when a Worker reports no declarations or presets
- [x] 16.3 Verify: local-ai + web tests (entry builder labels/states/targeting), typechecks, web build, targeted lint/format, `openspec validate --all --strict`

## 17. Pulled preset appears; finished successes leave the surface (amendment)

- [x] 17.1 Custom adapter: a successful install remembers the pulled declaration ids for this session so the preset lists immediately (even when the image was pulled privileged and normal-user inspection still fails); uninstall forgets the id again
- [x] 17.2 Panel: succeeded operation rows are not rendered (pending/running and failed-until-fixed still are)
- [x] 17.3 Verify: custom-adapter test (privileged-pull install then list shows the preset unloaded despite failing image inspection), web build/tests, targeted lint/format, `openspec validate --all --strict`

## 18. Stored sudo credential; Docker access through it (amendment)

- [x] 18.1 Contracts + DB: `set-sudo-credential`/`clear-sudo-credential` command kinds and payloads, `sudoCredentialStored` report flag, install-payload comment split (one-time vs stored); kind check constraint + generated migration
- [x] 18.2 local-ai package: optional deps `runPrivileged` seam; DockerRunner retries permission-denied invocations (incl. `available()`) through it once; DMR docker-CLI import packaging takes the same retry; tests (elevated detection/list/pull, no-seam behavior unchanged)
- [x] 18.3 Worker: sudo credential adapter over the machine credential store (dedicated account, replaceable upsert, forget cleanup); host set/clear branches, install precedence (payload > stored > instructions), lazy stored runner wired in startup, report flag; tests (store upsert, host set/clear/precedence/flag)
- [x] 18.4 Web: Workers tab Sudo password row + set/replace dialog + remove confirm (sealed commands, stored state from report); install dialog stored-password note in place of the one-time field; sudo hint for a stored-but-refused Docker; helper tests
- [x] 18.5 Verify: local-ai/Worker/web tests, typechecks (incl. web `tsc`), web build, targeted lint/format, `openspec validate --all --strict`; migration applied only against a real database (user-run dev services)

## 19. Vendor-aware GPU passthrough (amendment)

- [x] 19.1 Docker runner: classify detected GPU vendor from the hardware seam (vendor field, then device name; NVIDIA > AMD > Intel precedence); AMD/Intel substitute device passthrough for generic `--gpus` up front, NVIDIA retries `--runtime=nvidia` once on GPU-discovery refusal wording, same-name leftovers are removed before retry; operator-declared non-generic flags untouched; a Docker refusal naming a missing `--group-add` host group retries once with the group additions dropped (device passthrough kept); a container that exits during the health poll fails the start promptly instead of waiting out the deadline; preset recipes declare their required GPU vendor (with optional per-vendor variants) and a known mismatch fails unsupported at start/install before any container or pull, while unknown detection never blocks
- [x] 19.2 Tests: CDI-failure NVIDIA fallback (created container removed, runtime retry), name-conflict stale-container retry, AMD/Intel upfront rewrites, operator flags verbatim (no rewrite, no retry), missing-group retry dropping only the group additions, exited-container prompt failure, preset vendor blocked/variant/unknown cases
- [x] 19.3 Verify: local-ai tests + typecheck, Worker typecheck, targeted lint/format, `openspec validate --all --strict`

## 20. Preset deletion: uninstall removes container, image, and cached weights (amendment)

- [x] 20.1 OpenSpec catch-up + this amendment: tick amendments 18–19 against the shipped code/suites (their task text widened above to the group-retry, prompt-exit, and preset-vendor behavior that shipped with them), fix the stale command-kind list and wording in the delta spec, and add the preset-deletion requirement/scenarios above and the design section (why hidden, why dropped, why weights are the one scoped exception)
- [x] 20.2 local-ai custom adapter: `uninstall` stops/removes the declaration's container first (absent tolerated), removes the vendor-resolved image idempotently ("no such image" counts as deleted; a vendor block never refuses uninstall), deletes a still-own-recipe preset's `models--owner--repo` HF-cache entry (plus its lock) confined under `<stateDirectory>/hf-cache/hub` and kept while another declaration serves the same reference, and forgets session pulled/started marks; package uninstall comments gain the scoped exception; stub-docker + temp-state tests (full preset deletion then unlisted, container-present deletion, already-absent image, shared-reference weights kept, operator-override weights kept, image-rm failure leaves the preset listed)
- [x] 20.3 Host-local CLI: `uninstall --engine <id> [--model <id>] [--image <ref>]` beside `install` (manager surface + help + CLI test), so an on-host agent deletes a preset end to end with no server
- [x] 20.4 Web: `backendListEntries` marks per-declaration uninstallability (model-backed declarations yes, not-yet-pulled presets and the generic row no) and carries preset/image facts; the panel's uninstall target carries the declaration id/label/preset flag through to the signed command and the confirmation copy (preset: container + image + weights; operator declaration: container + image; engine-wide: existing copy); a preset model's row action becomes Uninstall… instead of container-only Remove…; helper tests for entry flags and the per-declaration uninstall gate
- [x] 20.5 Verify: local-ai + Worker unit + web tests, typechecks (local-ai, Worker, contracts where touched, web build), targeted lint/format, `openspec validate --all --strict`; real Docker/image/cache deletion on GPU hardware remains an owner-hardware check (no Docker in agent terminals), reported as such

## 21. DMR load/unload through its real routes (amendment)

- [x] 21.1 DMR adapter: load preloads via `POST /engines/v1/chat/completions` with `X-Preload-Only: true` and the model tag in the body, unload posts to `POST /engines/unload` with the tag in `models`, list/inspect residency crosses in `GET /engines/ps` best-effort, and `storeRoot` reads `GET /engines/df` (models + backend bytes); the invented `/models/{tag}/load|unload` suffixes and the `/df` route are gone
- [x] 21.2 Tests: stub preload-only request (header + body model, empty success), stub unload body/response, a preload refusal carrying the engine's text beside the fixed code, list residency from a stub `/engines/ps`, and the `/engines/df` byte sum
- [x] 21.3 Verify: local-ai tests + typecheck, targeted lint/format, `openspec validate --all --strict`; real-host probe against the live DMR (GGUF preload succeeds, lists loaded, unloads; the safetensors refusal is readable) reported as the owner-hardware check it is
