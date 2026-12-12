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

## 22. Load Review VRAM bar, overflow row actions, and backend row hint (amendment)

- [x] 22.1 OpenSpec catch-up (this amendment): the load-fit requirement now demands the banded VRAM meter with its breakdown in both wizard steps on every engine (weights-only lower-bound bar labelled as at least that share; no-context-knob engines sized at the served or trained-maximum context and labelled), model Register/Default loads… move to the overflow menu, the backend Configure… action is renamed Default loads… everywhere it is user-visible, and Backends rows carry facts only with exact steps unwrapped in the pop-ups; proposal and design wording updated to match, plus the docker-backends delta's action name
- [x] 22.2 Web pure helpers (`local-ai-preflight.ts`): `estimateFootprint` also returns the weights term and the sizing context it used; `sizingContextFor` (chosen → served → trained maximum) is the one fallback both the load fit and the panel's loaded-model basis use; `LoadFit` carries known/weights/KV/sizing-context beside its headline; `fitBreakdownLine` and `fitMeterValueText` label KV-sized vs weights-only bars honestly; unit tests for the fallback order, the labelled lower bound, and the carried fit figures
- [x] 22.3 Web load flow: the fit block (headline, meter, per-GPU share, breakdown) renders for every model-scoped form — no longer nested inside the context field, so Docker Model Runner safetensors/GGUF models and no-context custom declarations show it in the Configure step — and the Review step repeats the meter, per-GPU share, and breakdown from the draft fit instead of headline text alone; the served context a model report carries (its own endpoint, else its engine's) feeds the sizing fallback; one shared fit-meter component serves both steps with a known-aware value text (`~X of Y` vs `at least X of Y`)
- [x] 22.4 Web rows and labels: a model row's visible actions shrink to Load…/Unload plus the overflow menu, which now holds Default loads… (renamed from the visible Configure… button), Register where registerable, and the destructive action; backend rows rename Configure… to Default loads… and drop the long install-hint paragraph (facts line only — exact steps stay in the Install…/Default loads… pop-ups, whose wording now says Default loads…); the backend pop-up's store-root and endpoint lines wrap instead of truncating; dialog titles, step label, and save buttons follow the new name
- [x] 22.5 Verify: web preflight tests, web `vite:build`, targeted lint/format on touched paths, `openspec validate --all --strict`; a real Docker Model Runner load of a safetensors/GGUF model on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 23. Docker Model Runner per-model context (amendment)

- [x] 23.1 OpenSpec catch-up (this amendment): the context requirement gains the managed-DMR-context scenario and the lifecycle requirement the custom-code refusal scenario (no trust-remote-code override on DMR — upstream removed it from the allowlist — with vLLM (Docker) extra launch arguments named as the path); design records the `_configure` mechanism, the effective-context reporting, and the rejected alternatives
- [x] 23.2 local-ai DMR adapter: on load with a profile context, `POST /engines/_configure` (`context-size`) before the preload-only request, a refusal failing the load with its bounded excerpt; the configured context reported on the load result and best-effort in list/inspect from `GET /engines/_configure` (tag or bare-digest match, older DMRs without the route degrading to no reported context); stub-server tests (configure precedes preload with the exact body, no profile context sends no configure, a refusal fails the load without preloading, list crosses the configured context in)
- [x] 23.3 Web: DMR offers the context field like vLLM/Ollama (bounded at the trained maximum, live fit at the chosen context, saved through the shared profile path); a failed operation whose captured output names the trust-remote-code refusal gets guidance naming vLLM (Docker) extra launch arguments instead of a generic retry; helper tests for the field gate and the guidance detection
- [x] 23.4 Verify: local-ai tests + typecheck, Worker typecheck (profile plumbing unchanged), web tests + `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real DMR safetensors load at a chosen context on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 24. vLLM (Docker) vendor image resolution (amendment)

- [x] 24.1 OpenSpec catch-up (this amendment): the GPU-passthrough requirement gains the vendor-image scenario (official CUDA/ROCm/XPU/Ascend image resolved when the profile names none, override always wins, unknown keeps the CUDA default); design records the verified upstream images, the Ascend series/runtime boundaries, and the rejected alternatives
- [x] 24.2 Docker runner: Ascend joins the vendor classification (Ascend/DaVinci/Huawei names, precedence NVIDIA > AMD > Ascend > Intel) and the generic-`--gpus` passthrough swap (Ascend Docker Runtime path: manager device nodes plus `ASCEND_VISIBLE_DEVICES=all`), operator-declared flags still verbatim; stub-docker tests for classification, precedence, and the Ascend swap
- [x] 24.3 vLLM (Docker) adapter: image resolution at detection, install, pull, launch, and uninstall-without-a-named-image (profile image wins; AMD → `vllm/vllm-openai-rocm:latest`, Intel → `vllm/vllm-openai-xpu:latest`, Ascend → `quay.io/ascend/vllm-ascend:latest`, NVIDIA/unknown → today's CUDA default); stub-docker tests per vendor (launch argv carries that vendor's image and passthrough), the override-wins case, and detection following the resolved image
- [x] 24.4 Verify: local-ai tests + typecheck, targeted lint/format, `openspec validate --all --strict`; real launches on ROCm/XPU/Ascend hardware remain owner-hardware checks (no Docker in agent terminals), as does Intel/Ascend device enumeration in the Worker collector's seam

## 25. Cross-engine local import wiring and the DMR bundle store (amendment)

- [x] 25.1 OpenSpec catch-up (this amendment): the identical-weights requirement gains the DMR-to-vLLM (Docker) bind-mount scenario; design records the unwired machinery, the bundle-store mechanism, the readability/extraction boundaries, and the rejected export/link alternatives
- [x] 25.2 Digest/resolution identity: one shared fileset-digest helper used by the scanner and by safetensors resolution (digest only when every counted sibling's oid/size is known and the set is flat); `planImport` resolves a fileset digest through a directory an adapter described under its own digest; tests for the helper's equivalence, the resolution digest (and its absence when evidence is incomplete), and the shadowed-fileset plan
- [x] 25.3 DMR adapter: store-root discovery (`MODELS_PATH` → `~/.docker/models` → `docker-model-runner-models` volume mountpoint → rootful default, existence-checked) reported from `storeRoot`, and each model's extracted bundle directory stamped as its `storePath` in list/inspect when present; temp-home stub tests for the discovered root, the bundle path, and the undiscovered-store degradation
- [x] 25.4 Manager pull wiring: before the adapter pull, attempt the local import (digest-indexed plan → target `importLocal` with the pull reference as model id) and fall back to the ordinary pull on any miss or failure, including the unreadable-store case; manager test proving a digest-matched local copy imports instead of pulling (and the no-match case still pulls)
- [x] 25.5 Verify: local-ai tests + typecheck, Worker typecheck, targeted lint/format, `openspec validate --all --strict`; a real DMR-bundle-to-ROCm-vLLM load on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 26. One entry per weights, load on any runner (amendment)

- [x] 26.1 OpenSpec catch-up (this amendment): the settings-surface requirement gains the one-entry-per-weights and load-on-another-runner scenarios; design records the presentation-grouping keys, primary-instance choice, pull-then-load sequencing, and rejected alternatives
- [x] 26.2 Web grouping helpers (`local-ai-preflight.ts`): `modelsRepresentSameWeights` (digest equality, else normalized upstream slug + equal reported size), `groupModelInstances` preserving list order, and group-aware backend chips (folded instances present with their states); unit tests for digest grouping, slug+size grouping across differing engine digests, and the non-grouping cases (different size, unknown size, different slug)
- [x] 26.3 Web panel: one row per group (loaded instance primary, entry count by groups), folded siblings and available backends offered as Load/Unload on <runner> overflow actions — siblings open their own load dialog/toggle directly, absent backends queue the pull (local import when weights exist) and then open the target runner's load dialog modelled from the entry's facts, custom-image excepted
- [x] 26.4 Verify: web tests + `vite:build`, targeted lint/format, `openspec validate --all --strict`; real cross-runner loads on GPU hardware remain owner-hardware checks (no Docker in agent terminals)

## 27. Grouping keys that match reported reality (bugfix amendment)

- [x] 27.1 The §26 keys (digest equality, else exact size equality) never fired for a DMR-to-vLLM pair: DMR reports a manifest digest and a human-rounded size, the import a fileset digest and exact hub bytes, so duplicate rows stood. Grouping now also folds instances serving from the same `storePath` directory, treats sizes as approximately equal within 2% (floor 2 MiB), groups by normalized identity when a size is unreported (container-derived instances after a Worker restart), and strips hub-host slug tokens (`hf-co-…`) the container-slug form carries; design wording updated to match
- [x] 27.2 Verify: web preflight tests (approximately-equal sizes, unreported size by identity, container-slug form, same-directory folding regardless of reported name/size), `vite:build`, targeted lint/format, `openspec validate --all --strict`

## 28. Engine choice on the Load button, operation outcomes as notifications (amendment)

- [x] 28.1 OpenSpec catch-up (this amendment): the settings-surface requirement moves runner choice from the overflow menu to the Load…/Unload button's engine menu with per-backend VRAM fits and disabled missing entries, a lifecycle requirement separates in-place panel state from notification outcomes, and the notifications capability gains the local-AI operation kinds, producer, and path; design records the candidate reuse, exactly-once receipt producer, body limits, and rejected placements
- [x] 28.2 Contracts (`packages/contracts/src/notifications/contract.ts`): `local_ai_operation_finished`/`local_ai_operation_failed` kinds in the `workers` category, fixed titles, the Local AI settings path, and the bounded sealed-body builder naming verb, Worker, backend hint, and fixed code; schema check derives from the kind list so the generated migration carries the widened constraint
- [x] 28.3 Server producer (`packages/agent-runtime/src/workers/local-ai.ts`): terminal `finish` (and startup `recover`) of a notifiable kind notifies the queuing owner exactly once through the injected best-effort port announced by job, never failing the receipt; quiet kinds, repeated receipts, and a null port stay silent; integration tests (finished, failed with code, repeated receipt, quiet kind)
- [x] 28.4 Web candidates (`local-ai-preflight.ts`): one pure candidate list per folded entry (present instance, importable backend, disabled missing backend) reusing chip compatibility, plus the operation-row coverage rule (in-flight duplicated by a model row hides unless it carries progress; a same-code failure hides unless it carries engine output or an install retry); unit tests for both
- [x] 28.5 Web panel/dialogs: split Load…/Unload button with the engine menu (per-candidate state + VRAM fit, main button unchanged one-click behavior, overflow loses its runner items), load-dialog Review names the engine, queued/saved success toasts removed, synchronous local-AI failures render as notifications-toaster cards via one helper in `notification-toast.tsx`; targeted web tests, `vite:build`, lint/format on touched paths
- [x] 28.6 Verify: contracts/server/web targeted tests + typechecks, `openspec validate --all --strict`; real cross-engine loads and push delivery on GPU hardware remain owner-hardware checks (no Docker in agent terminals)

## 29. Engine selector inside the load pop-up; vLLM VRAM bar fix (amendment)

- [x] 29.1 OpenSpec catch-up (this amendment): the §28 button-menu placement is superseded by a selector inside the Load… pop-up (rows with state and VRAM fit, disabled missing rows, no selector for one backend), plus the sizeless-instance sibling-sizing scenario; design records the placement correction and both layers of the bar fix
- [x] 29.2 Manager facts keying (`packages/local-ai/src/manager.ts`): facts key by container-slug form with hub-host tokens stripped, so pull-time facts merge into container-derived slug instances after a restart (quant tokens still distinct); manager test proving a reference-keyed fact fills a slug instance's size/KV/trained maximum
- [x] 29.3 Web pop-up (`local-ai-load-dialog.tsx`, `local-ai-panel.tsx`): group-aware load dialog with the engine selector as its first field (per-backend state + VRAM fit via the shared candidate list and fit text, import-then-load sequencing between save and load, loaded row's in-pop-up Unload, single-backend pop-ups unchanged), the split button/menu removed, and the row button opening the group pop-up whenever several backends can serve the entry
- [x] 29.4 Web sibling facts (`local-ai-preflight.ts`): `effectiveModelFacts` (own facts first, then any folded sibling) feeding both the selector rows' fit text and the chosen backend's form/meter, with unit tests for the sizeless-vLLM-from-DMR-sibling case; verify with local-ai + web tests, typechecks (`local-ai`, Worker), `vite:build`, targeted lint/format, `openspec validate --all --strict`

## 30. Failures ride the model row; silent-death excerpts (amendment)

- [x] 30.1 OpenSpec catch-up (this amendment): the lifecycle requirement moves failures onto their model row (never a separate operation box; model-less failures keep theirs) with the duplicated-failure and silent-death scenarios; design records the one-home rule, the fallback excerpt lines, and the rejected alternatives
- [x] 30.2 Web (`local-ai-panel.tsx`, `local-ai-preflight.ts`): the newest failed operation against a folded entry rides that entry's model row (effective code, View engine output with its detail/title, install retry, trust-remote-code guidance), and `operationCoveredByModelRow` covers any failure whose model has a row; unit tests for the coverage rule
- [x] 30.3 Adapters (`packages/local-ai/src/engines/vllm.ts`, `custom.ts`): Docker start health/run failures with empty output carry an honest fallback excerpt line, and unexpected start throws keep their bounded message as detail; stub-docker tests for the empty-logs unhealthy start on both adapters
- [x] 30.4 Verify: local-ai + web tests, `local-ai`/Worker typechecks, `vite:build`, targeted lint/format, `openspec validate --all --strict`; the exact death of the reported container (empty logs) remains readable only on that machine

## 31. Plain vLLM launches request a GPU; container logs read both streams (amendment)

- [x] 31.1 OpenSpec catch-up (this amendment): the GPU-passthrough requirement gains the plain-single-GPU-launch scenario and the operation-lifecycle requirement the stderr-traceback scenario; design records both root causes and the rejected alternatives
- [x] 31.2 Shared Docker logs (`packages/local-ai/src/engines/docker.ts`): the failed-start log excerpt and a bounded both-streams log-tail helper join stdout then stderr, closing tracebacks included; the vLLM, custom-image, Ollama-Docker, and Hipfire-Docker `tailLog` paths use it; stub-docker tests for stderr-only output on the excerpt and the tail
- [x] 31.3 vLLM adapter (`packages/local-ai/src/engines/vllm.ts`): a profile without verbatim `gpuFlags` always launches with the generic `--gpus=all` request (the runner resolves it per vendor), with an explicit `cpu`/`none` profile device as the no-GPU opt-out; stub-docker argv tests for the plain launch and the opt-out replacing the old no-flag default
- [x] 31.4 Verify: local-ai tests + typecheck, Worker typecheck, targeted lint/format, `openspec validate --all --strict`; a real plain-profile vLLM load on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 32. DMR-to-vLLM imports survive restarts and resolve by repository (amendment)

- [x] 32.1 OpenSpec catch-up (this amendment): the identical-weights requirement gains the DMR-tag-resolution, restart-survival, and symlinked-bundle scenarios; design records the three stacked breaks and the rejected alternatives
- [x] 32.2 Reference parsing (`packages/local-ai/src/reference/resolve.ts`): a Docker `:tag` suffix on the repository segment of a Hugging Face host reference is stripped when resolving, so `huggingface.co/<owner>/<repo>:latest` queries `<owner>/<repo>`; parse/resolve tests for the host forms, engine-tag forms untouched
- [x] 32.3 Store scan (`packages/local-ai/src/store/digest.ts`): file symlinks under a store root are followed into the index (directory symlinks still never followed), so a content-addressed bundle's fileset digest exists for import planning; temp-store symlink test
- [x] 32.4 vLLM adapter (`packages/local-ai/src/engines/vllm.ts`): known models (reference, local weights directory, digest, context) persist to a machine-local JSON file in the state directory and reload lazily, a recorded-but-vanished weights directory falls back to the hub reference at start, and the container model argument is the normalized hub repository (never a host/tag form or slug) when no local directory serves, with a hub-slug load that has no recorded entry refusing before launch; stub-docker tests for restart reload, vanished-directory fallback, tag-form normalization, and the pre-launch refusal
- [x] 32.5 Verify: local-ai tests + typecheck, Worker typecheck + local-ai unit tests, targeted lint/format, `openspec validate --all --strict`; a real DMR-to-vLLM load on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 33. Per-model trust-remote-code for vLLM (Docker) (amendment)

- [x] 33.1 OpenSpec catch-up (this amendment): the tuning requirement gains the per-model trust-remote-code scenario and the load-config requirement the confirmation scenario; design records the dedicated-field choice and the placement
- [x] 33.2 Contracts + Worker translation (`packages/contracts/src/local-ai/profiles.ts`, `packages/worker/src/local-ai/host.ts`, `packages/local-ai/src/types.ts`): the vLLM profile gains an optional validated `trustRemoteCode` boolean, carried end to end and absent on older profiles
- [x] 33.3 vLLM adapter (`packages/local-ai/src/engines/vllm.ts`): a saved `trustRemoteCode: true` appends `--trust-remote-code` after the managed flags (extra launch arguments still last); unset/false launches byte-identically; stub-docker argv tests for both
- [x] 33.4 Web (`local-ai-model-config.tsx`, `local-ai-preflight.ts`, `local-ai-load-dialog.tsx`): a Trust remote code switch in the load Configure step (and in Default loads) gated by an AlertDialog danger confirmation on enabling, the choice named in the Review summary, the config-fields matrix gains the knob for vLLM only, and the DMR refusal guidance names the toggle; helper tests for the field gate and guidance
- [x] 33.5 Verify: local-ai + contracts/Worker typechecks and local-ai tests, web tests + `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real custom-code model load on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 34. KV cache dtype choices are values vLLM accepts (amendment)

- [x] 34.1 OpenSpec catch-up (this amendment): the tuning requirement gains the valid-dtype/migration scenario; design records the root cause and the rejected alternatives
- [x] 34.2 Web (`local-ai-preflight.ts`, `local-ai-model-config.tsx`): the KV dtype dropdown offers only current vLLM values (`float16`, `bfloat16`, `fp8`, `fp8_e4m3`, `fp8_e5m2`, engine default) and a saved legacy value is normalized on open (`fp16`→`float16`, `bf16`→`bfloat16`, `q8_0`/`q4_0`→`fp8`, unrecognized→engine default) so the next save migrates it; estimator dtype mapping follows the valid names; helper tests
- [x] 34.3 Worker preflight + vLLM adapter (`packages/local-ai/src/preflight.ts`, `engines/vllm.ts`): the estimator maps the fp8 family to one byte (legacy quant names no longer sized as valid), and the adapter canonicalizes the `fp16`/`bf16` spellings at launch for profiles saved outside the dialog; argv + sizing tests
- [x] 34.4 Verify: local-ai + web tests, typechecks (`local-ai`, Worker, contracts where touched), web `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real load at a chosen KV dtype on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 35. Container log excerpts anchor on the root-cause exception (amendment)

- [x] 35.1 OpenSpec catch-up (this amendment): the operation-lifecycle requirement gains the chained-failure scenario; design records the selection rule and its bounds
- [x] 35.2 Shared Docker logs (`packages/local-ai/src/engines/docker.ts`): the failed-start excerpt reads a deeper log tail (200 lines) and, when the tail exceeds the excerpt bound, selects from the first exception-summary line (its following context plus the final wrapper lines) instead of only the last lines; stub-docker test with a root-cause traceback buried above a long wrapper chain
- [x] 35.3 Verify: local-ai tests + typecheck, targeted lint/format, `openspec validate --all --strict`; the reported container's actual root cause remains readable only on that machine (its wrapper tail alone does not name it)

## 36. Load fit budgets by utilization; explicit KV cache size for headroom (amendment)

- [x] 36.1 OpenSpec catch-up (this amendment): the tuning requirement gains the utilization-budget and explicit-KV-size scenarios; design records the reservation-vs-requirement distinction and the estimator non-change
- [x] 36.2 Contracts + Worker translation + package types: the vLLM profile gains an optional validated `kvCacheMemoryBytes` (positive bounded integer), carried end to end like `trustRemoteCode`
- [x] 36.3 vLLM adapter (`packages/local-ai/src/engines/vllm.ts`): a saved `kvCacheMemoryBytes` launches `--kv-cache-memory-bytes=<n>` and omits `--gpu-memory-utilization` (which it overrides); unset launches byte-identically; stub-docker argv tests for both
- [x] 36.4 Web fit (`local-ai-preflight.ts`, `local-ai-meter.tsx`): `loadFit` gains the saved utilization as its budget (verdicts, meter denominator, and breakdown reservation wording follow the budget); helper tests for budgeted fits
- [x] 36.5 Web dialog (`local-ai-model-config.tsx`): GPU memory utilization moves to the primary Configure area with plain-language reservation/headroom wording, a KV cache memory (bytes) field names its override trade-off where set, the config-fields matrix gains the knob for vLLM only, and the draft fit passes the saved utilization
- [x] 36.6 Verify: local-ai + web tests, typechecks (`local-ai`, Worker, contracts), web `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real load at a chosen utilization/KV size on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 37. KV-space refusals name the fitting context in row guidance (amendment)

- [x] 37.1 OpenSpec catch-up (this amendment): the operation-lifecycle requirement gains the KV-space guidance scenario; design records the derivation
- [x] 37.2 Web (`local-ai-preflight.ts`, `local-ai-panel.tsx`): a pure hint helper extracts vLLM's estimated maximum model length from a KV-space refusal excerpt and composes the set-context guidance, wired beside the trust-remote-code hint at both failure surfaces; helper tests for the extraction and non-matching excerpts
- [x] 37.3 Verify: web tests + `vite:build`, targeted lint/format, `openspec validate --all --strict`

## 38. Measured loaded weight size feeds later fits (amendment)

- [x] 38.1 OpenSpec catch-up (this amendment): the tuning requirement gains the measured-load-size scenario; design records the one-time log read, the persistence, and the rejected alternatives
- [x] 38.2 vLLM adapter (`packages/local-ai/src/engines/vllm.ts`): after a healthy start, parse the engine's `Model loading took <n> GiB` line from the container logs (best effort, once per start), persist it with the known model (`vllm-models.json`), and report it as the model's size so download-size facts no longer mask it; stub-docker tests for the measurement, its restart persistence, and the no-line fallback
- [x] 38.3 Verify: local-ai tests + typecheck, targeted lint/format, `openspec validate --all --strict`; the measured line itself remains readable only on that machine

## 39. Measured footprint capture searches the whole log; measured fits drop the multiplier (amendment)

- [x] 39.1 OpenSpec catch-up (this amendment): the tuning requirement gains the measured-footprint scenario; design records the full-log capture fix and the estimator branch
- [x] 39.2 Contracts + Worker report + package types: model reports gain an optional `measuredFootprintBytes` (engine-measured non-KV footprint from the last start), carried end to end
- [x] 39.3 vLLM adapter (`packages/local-ai/src/engines/vllm.ts`): the once-per-start measurement reads the container's full log (not a 200-line tail — the loading line sits near the log's start on long boots), prefers the `Actual usage` consumed+peak+graphs sum when profiling printed it, else the loader line, persists both measured values, and reports them; stub tests with the loading line buried under hundreds of later lines
- [x] 39.4 Web estimator (`local-ai-preflight.ts`, panel/load-dialog/model-config): a measured footprint replaces the weights term and drops the overhead multiplier (fixed margin only), sourced from the model's own report only (never a folded sibling on another engine); helper tests for measured vs download-sized estimates
- [x] 39.5 Verify: local-ai + web tests, typechecks (`local-ai`, Worker, contracts), web `vite:build`, targeted lint/format, `openspec validate --all --strict`; the next successful load on the reporting machine remains the owner-hardware confirmation

## 40. Failed starts record their measured size; looped models size KV per loop (amendment)

- [x] 40.1 OpenSpec catch-up (this amendment): the tuning requirement gains the failed-load measurement and per-loop KV scenarios; design records the healthy-only capture gap, the rotary-buffer root cause, and the rejected alternatives
- [x] 40.2 vLLM adapter (`packages/local-ai/src/engines/vllm.ts`): the once-per-start full-log measurement runs on failed starts too (persisting before the failure is reported, changing nothing when no line printed) and accepts the older four-term `Actual usage` wording; stub tests for a failed start recording the measured size/footprint and for the four-term parse
- [x] 40.3 Reference resolution (`packages/local-ai/src/reference/resolve.ts`): KV evidence multiplies physical layers by the config's loop count (`loop_loss_weights` length + 1, else `num_loops`, sane range only); resolution tests for looped and unlooped configs
- [x] 40.4 Verify: local-ai + web tests, typechecks, targeted lint/format, `openspec validate --all --strict`; a real failed load at a too-small budget on GPU hardware remains an owner-hardware check (no Docker in agent terminals)

## 41. Extensible-cache zero-block refusals name the classic-cache remedy (amendment)

- [x] 41.1 OpenSpec catch-up (this amendment): the operation-lifecycle requirement gains the extensible-cache refusal scenario; design records the margin-floor arithmetic (0 blocks at any utilization on tight headroom) and the rejected estimator-side alternatives
- [x] 41.2 Web (`local-ai-preflight.ts`, `local-ai-panel.tsx`, `local-ai-model-config.tsx`): a pure hint helper lifts the zero-block refusal shape (and the engine's suggested classic KV bytes when the excerpt carries them) into the disable-the-extensible-cache guidance at both failure surfaces, and the utilization field's description names the measured-margin sizing so a lower share is not read as a guaranteed-safe headroom lever; helper tests against the reported refusal lines
- [x] 41.3 Verify: web tests + `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real load with the flag on the reporting machine remains the owner-hardware confirmation

## 42. Extensible-cache and eager switches with Radium defaults (amendment)

- [x] 42.1 OpenSpec catch-up (this amendment): the tuning requirement gains the two-switches scenario (defaults: extensible-cache disable on, enforce-eager off) and §41's remedy now names the switch; design records the defaults and the rejected alternatives
- [x] 42.2 Contracts + package types + Worker translation (`profiles.ts`, `types.ts`, `host.ts`): the vLLM profile gains optional validated `disableExtensibleKvCache`/`enforceEager` booleans, absent reading as the Radium defaults above
- [x] 42.3 vLLM adapter (`engines/vllm.ts`): `--no-enable-extensible-kv-cache` appends unless explicitly saved off, `--enforce-eager` only when saved on, extra launch arguments still last; stub argv tests for absent/true/false of both
- [x] 42.4 Web (`local-ai-model-config.tsx`, `local-ai-preflight.ts`, `local-ai-load-dialog.tsx`, `local-ai-panel.tsx` via the §41 hint): both switches under Advanced Options (per-model and Default loads…), saved extra-argument copies migrate into the switches on open, the Review summary names the non-default choices, the config-fields matrix gates both to vLLM (Docker); helper + matrix tests
- [x] 42.5 Verify: contracts/local-ai/Worker typechecks, local-ai + web tests, `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real load on the reporting machine remains the owner-hardware confirmation

## 43. Model-first rows: visible Unload, sizeless folding, honest chips (amendment)

- [x] 43.1 OpenSpec catch-up (this amendment): the model-focused surface requirement gains the loaded-shows-Unload, several-loaded-unloads-through-the-selector, sizeless-DMR/vLLM-pair, and unknown-residency-chip scenarios; design records the residency-keyed action and the repository-segment folding rule
- [x] 43.2 Web grouping (`local-ai-preflight.ts`, `local-ai-panel.tsx`): repository-segment folding (equality/token-boundary suffix, quant-suffixed segment only at approximately equal sizes, segment matches fold with a size unreported on either side); primary instance prefers loaded, then a known state, then unknown; present chips read Present for unknown-state instances instead of the raw lifecycle word; helper tests for the DMR `ai/<repo>` vs sizeless vLLM pair, the quant-segment gate, and the chip wording
- [x] 43.3 Row action + unload pop-up (`local-ai-panel.tsx`, `local-ai-load-dialog.tsx`): a loaded entry shows Unload directly when one copy is loaded (even when another backend could serve/import), and Unload… opening the selector in unload mode when several copies are loaded, where the picked backend unloads alone; load-dialog unload mode (title/copy, per-backend Unload, no configure form for an unloaded pick)
- [x] 43.4 Docker status (`packages/local-ai/src/engines/docker.ts`): `Removing` maps to the removing state instead of unknown; stub tests
- [x] 43.5 Verify: web + local-ai tests, typechecks where touched, `vite:build`, targeted lint/format, `openspec validate --all --strict`

## 44. Registration: Radium Local AI provider, flavors, merged offers (amendment)

- [x] 44.1 OpenSpec catch-up (this amendment): the Gateway registration requirement gains the Radium Local AI provider, flavor/custom-ID, merged-offers, and per-Worker endpoint-guard scenarios; design records the one-endpoint-per-provider constraint and the rejected literal-one-provider and per-offer-endpoint alternatives
- [x] 44.2 Registration helpers (`local-ai-preflight.ts`): provider name/catalogue identity constants, scoped provider slugs (per backend default, per Worker optional), author fallback under Radium Local AI, and the registered-ID slug derivation; helper tests
- [x] 44.3 Register pop-up (`local-ai-register-dialog.tsx`, `local-ai-panel.tsx`): Register… opens a pop-up with the autogenerated editable registered ID (flavor suffix or custom ID), the scope choice, and the catalogue-slug preview; confirming merges through `addModels` into the existing provider or `import`s a new Radium Local AI provider, keeps the dummy credential behaviour, and refuses a per-Worker scope whose endpoint differs from the existing provider's
- [x] 44.4 Verify: web tests + `vite:build`, targeted lint/format, `openspec validate --all --strict`; an existing owner provider snapshot is never rewritten by the new path (old providers remain until the owner removes them)

## 45. Reasoning parser separation on vLLM (amendment)

- [x] 45.1 OpenSpec catch-up (this amendment): the tuning requirement gains the reasoning-parser scenario; design records the launch-flag gap and the opt-in (never auto-defaulted) choice
- [x] 45.2 Contracts + package types + Worker translation (`profiles.ts`, `types.ts`, `host.ts`): the vLLM profile gains an optional validated `reasoningParser` name token, carried end to end and absent on older profiles
- [x] 45.3 vLLM adapter (`engines/vllm.ts`): a saved `reasoningParser` appends `--reasoning-parser <name>` before the extra launch arguments; unset launches byte-identically; stub argv tests for both
- [x] 45.4 Web (`local-ai-model-config.tsx`, `local-ai-preflight.ts`, `local-ai-load-dialog.tsx`, `local-ai-panel.tsx`): a Reasoning parser choice in Advanced Options (vLLM only, engine default = none, current vLLM parser names offered), saved extra-argument copies migrate into the choice on open, the Review summary names the parser, the config-fields matrix gains the knob for vLLM (Docker) only, and registration advertises reasoning when the saved profile carries a parser; helper + matrix tests
- [x] 45.5 Verify: contracts/local-ai/Worker typechecks, local-ai + web tests, `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real reasoning-model load separating thinking in chat remains the owner-hardware confirmation

## 46. Tool-call parser on vLLM; parser names as free inputs (amendment)

- [x] 46.1 OpenSpec catch-up (this amendment): the tuning requirement gains the tool-call-parser scenario; design records the mandatory auto-tool-choice companion and the free-input-over-dropdown choice
- [x] 46.2 Contracts + package types + Worker translation: the vLLM profile gains an optional validated `toolCallParser` name token, carried end to end and absent on older profiles
- [x] 46.3 vLLM adapter: a saved `toolCallParser` launches `--enable-auto-tool-choice --tool-call-parser <name>` before the extra launch arguments; unset launches byte-identically; stub argv tests for both
- [x] 46.4 Web (`local-ai-model-config.tsx`, `local-ai-preflight.ts`, `local-ai-load-dialog.tsx`, `local-ai-panel.tsx`): both parser fields become free inputs with datalist suggestions (`nanbeige` added to both lists), hand-typed `--tool-call-parser`/`--enable-auto-tool-choice` copies migrate out of Extra launch arguments on open, the Review summary names a saved tool parser, the config-fields matrix gains the knob for vLLM (Docker) only, and registration advertises tool support when the saved profile carries one; helper + matrix tests
- [x] 46.5 Verify: contracts/local-ai/Worker typechecks, local-ai + web tests, `vite:build`, targeted lint/format, `openspec validate --all --strict`; a real tool-calling round trip on the reporting machine remains the owner-hardware confirmation

## 47. Hipfire honesty: idle unload, KV-aware estimates, converted-format isolation, offline refresh (amendment)

- [x] 47.1 OpenSpec catch-up (this amendment): the tuning requirement gains the Hipfire idle-unload scenario, the context requirement gains the nested/hybrid-KV scenario and the engine-default sizing rule, the identical-weights requirement gains the converted-format scenario, the residency requirement gains the named-self-unload scenario, and the reported-state requirement gains the offline-refresh scenario; design records the mechanisms and rejected alternatives
- [x] 47.2 Contracts + package types + Worker translation (`profiles.ts`, `types.ts`, `host.ts`, `report.ts`, Worker config facts): the Hipfire profile gains optional validated `idleTimeoutSeconds` (0 = never, unset = Hipfire's own default); `ModelInfo`/model reports and persisted facts gain the daemon-reported `kvCacheDtype`
- [x] 47.3 Hipfire adapter (`engines/hipfire.ts`): models carry format `hipfire` (quant from the MQ/HFQ file name); residency also reads the daemon-reported KV mode (`/stats` loaded config, models-list load summary, defensively) onto the resident model; a saved `idleTimeoutSeconds` passes `--idle-timeout` to the owned daemon spawn and the Docker container's serve command, unset passes nothing; stub tests for spawn/container argv, format/quant, and KV-mode overlay
- [x] 47.4 Resolution + preflight arithmetic (`reference/resolve.ts`, `preflight.ts` + web mirror): config evidence descends into `text_config`/`language_config`; KV layers count only full-attention layers (`layer_types`, else `full_attention_interval`); the dtype multiplier learns the documented `q8`/`q8_0` (34/32 B) and `f32` (4 B) element sizes, everything unrecognized staying conservative; tests both sides
- [x] 47.5 Manager facts (`manager.ts`): a daemon-reported KV mode learned in a snapshot persists as a fact (change-only) so unloaded estimates keep it across restarts; adapter format wins over resolution format in pull facts
- [x] 47.6 Web (`local-ai-preflight.ts`, `local-ai-panel.tsx`, `local-ai-model-config.tsx`, `local-ai-load-dialog.tsx`): engine sizing defaults (Hipfire: 32,768-token default context capped by trained, `q8` KV) applied at every estimate site with saved/reported dtype taking precedence; a Hipfire model never folds into a non-Hipfire entry; the idle-unload cue names the mechanism on Hipfire rows from the saved value; the idle-unload field joins the Hipfire config form (model + engine scopes); Refresh queues for every enrolled Worker (offline included, claimed on reconnect) and disables only with none enrolled; helper + matrix tests
- [x] 47.7 Verify: local-ai + worker + web tests, typechecks where touched, `vite:build`, targeted lint/format, `openspec validate --all --strict`; real Hipfire daemon behaviour on AMD hardware remains the owner-hardware confirmation

## 48. Registration: one physical workspace provider, custom local-AI AI-SDK provider (amendment)

- [x] 48.1 OpenSpec catch-up (this amendment): the Gateway registration requirement gains the one-physical-provider, sibling-offers and endpoint-refusal scenarios (superseding the per-Worker scope guard), and the residency requirement now covers sibling offers; design records the custom-provider mechanism and the costs accepted from the earlier rejection
- [x] 48.2 Contracts (`gateway/provider.ts`, `local-ai/contract.ts`): `radium-local-ai` adapter id + canonical slug constants, optional offer `endpoint`, deterministic offer-key/candidate-id helpers, offer-scoped loaded-marker key
- [x] 48.3 Custom AI-SDK provider (`gateway/local-ai-provider.ts`, `connector.ts`, translator capability parity): `ProviderV4` delegating per upstream id to the offer endpoint's OpenAI-compatible provider; routed provider built from the picked offer
- [x] 48.4 Routable expansion (`routable.ts`, `models-router.ts`): a local snapshot's matching offers become offer-level candidates (public slug unchanged), listings dedupe to one provider entry per model, member-facing offers strip endpoints
- [x] 48.5 Routing identity (`routing/selection.ts`, `preferences.ts`, `state.ts`, `execute.ts`): candidate ids threaded through cursor, session bindings, cooldown keys (per-offer, provider reset still matches), failover tried-set and loaded subset; pins, ordering and metrics still key on the public slug
- [x] 48.6 Provider writes (`providers-router.ts`): canonical slug and per-offer endpoint required for the local adapter, endpoints refused elsewhere, `addModels` merges by offer identity
- [x] 48.7 Loaded markers (`agent-runtime/src/workers/local-ai.ts`): per-offer markers for the local provider, matched on reported endpoint as well as upstream id; gateway reader offer-aware
- [x] 48.8 Web registration (`local-ai-panel.tsx`, `local-ai-register-dialog.tsx`, `local-ai-preflight.ts`): always the one `radium-local-ai` provider (scope choice gone), offer endpoint recorded, dummy credential created once; helper/dialog tests updated
- [x] 48.9 Verify: gateway policy + web tests, server local-AI e2e (two engine endpoints, one catalogue model: loaded wins, dead endpoint fails over to its sibling, one usage row under the one slug), typechecks, `vite:build`, targeted lint/format, `openspec validate --all --strict`; the DB-backed e2e ran green against the test services; real engine runs on GPU hardware remain owner-hardware checks

## 49. Hipfire serve settings actually apply; tag-policy sizing and learned KV evidence (amendment)

- [x] 49.1 OpenSpec catch-up (this amendment): the tuning requirement gains the saved-serve-setting-applies-on-next-load and Hipfire context/KV scenarios, the context requirement's engine-default sizing scenario drops its blanket Hipfire 32,768 parenthetical and gains the tag-policy sizing and learned-evidence scenarios; design records the restart-to-apply mechanism, the tag-policy sizing, the base-checkpoint evidence learning, and rejected alternatives
- [x] 49.2 Hipfire adapter (`engines/hipfire.ts`): one serve-argv builder from the saved profile (`--max-seq` from `contextLength`, `--kv-mode` from `kvCacheDtype`, `--idle-timeout` as today; unset passes nothing) shared by the owned spawn and the Docker container serve command; `ensureServing` restarts/recreates when a healthy daemon/container's applied signature differs from the desired argv (owned stop, external CLI stop, container recreate with volumes untouched) and never restarts on a match or with nothing saved; load-summary parsing learns the current `kv`/`context` facet shapes (layout token, split `K=q8 V=q8`, leading admitted context, `model N` trained detail); stub tests for argv, restart-to-apply in both modes, match-no-restart, and summary parsing
- [x] 49.3 Evidence learning (`reference/resolve.ts`, `manager.ts`): an exported best-effort base-checkpoint evidence fetch (registry repository from the pulled file's stem → hub card `base_model` → existing HF resolution evidence, bounded and swallowing every failure) learned at Hipfire pull time and, for facts still lacking KV evidence, from the snapshot path on a per-model cooldown, persisted through the facts store; manager tests for learning, persistence across the merge, cooldown, and silent degradation
- [x] 49.4 Estimator arithmetic (`preflight.ts` + web mirror): the dtype multiplier learns packed-bit modes (`fwht2`/`3`/`4`, `asym`/`turbo`/`lloyd` spellings at bits/8); tests pinning both sides
- [x] 49.5 Web (`local-ai-preflight.ts`, `local-ai-panel.tsx`, `local-ai-model-config.tsx`): Hipfire config fields gain context + KV precision (Hipfire values with per-engine normalization, KV copy naming weights-quant as pull-time); sizing defaults follow Hipfire's tag-family policy (threaded model id, trained cap, daemon-reported context still winning) at every estimate site; context slider bounded for Hipfire without trained facts; helper + matrix tests
- [x] 49.6 Verify: local-ai + worker + web tests, typechecks where touched, `vite:build`, targeted lint/format, `openspec validate --all --strict`; real Hipfire daemon behaviour on AMD hardware (serve flag acceptance per build, stats/summary shapes, container recreation, resident VRAM vs the band) remains the owner-hardware confirmation
- [x] 49.7 Evidence derivation hardening (owner report: context still absent from the estimate): repository derivation no longer depends on the CLI listing carrying a store path — candidates are tried in order (store file stem, file-named model id stem, tag-derived family-size stem with trailing quant tokens dropped), each a bounded best-effort probe whose miss learns nothing; manager tests for path-less models in both id shapes

## 50. Hipfire split-KV sizing and restart pre-warm (amendment)

- [x] 50.1 OpenSpec catch-up (this amendment): the tuning requirement gains the restart-keeps-resident and split-K/V sizing scenarios; design records the axis-averaged sizing, the load-summary-over-stats precedence, and the serve-positional pre-warm threading from the owner's daemon log
- [x] 50.2 Estimator arithmetic (`preflight.ts` + web mirror): the dtype multiplier resolves split tokens (`k+v` averaged axis sizes) and packed-bit presets at their seeded pair average with Q8 V; whole-cache modes unchanged; tests pinning both sides (superseding 49.4's whole-cache packed-bit expectations)
- [x] 50.3 Hipfire adapter (`engines/hipfire.ts`): load-summary split facets normalize to the composite token (equal axes collapse as today); HTTP enrichment runs before the `/stats` overlay so the resolved layout wins; serve (re)starts thread a pre-warm model — the load/start operation's model, else the resident model read before the stop — as the serve positional on the owned spawn and the container command, signature and no-model behaviour unchanged; stub tests for composite parsing, enrichment precedence, and pre-warm argv in both modes
- [x] 50.4 Verify: local-ai + worker + web tests, typechecks where touched, `vite:build`, targeted lint/format, `openspec validate --all --strict`; the prompting daemon log already proves the split layout and pre-warm switch on the owner's gfx1200 hardware, and the positional pre-warm on other builds remains the owner-hardware confirmation

## 51. Hipfire full-window sizing and load UI

- [x] 51.1 Share package sizing, account for per-head scales and local fit projections, and carry the optional projection through Worker reports.
- [x] 51.2 Offer fitting context, correct default and resident precedence, and simplify repeated status, meter and dialog copy.
- [x] 51.3 Verify package, Worker and web regressions, typechecks, web build, scoped lint and formatting and strict OpenSpec validation. Local AI, contracts and Worker typechecks passed; the separate web typecheck still reports errors outside Local AI. Real AMD memory use and Hipfire CLI execution remain hardware checks.

## 52. Recover Docker daemons

- [x] 52.1 Detect offline Docker daemons, expose signed owner Start and Restart in Backends and verify adapter, Worker, contract and web behavior. Stub Docker and signed Worker unit checks passed; live container recovery remains an owner-host check.

## 53. Hipfire unload and outages

- [x] 53.1 Restart idle on model unload, preserve last known inventory on failed reads, warn and offer recovery in the model list, and verify regressions. Adapter, Worker and Web unit tests and the Web build passed. Live Hipfire recovery needs an owner-host check.

## 54. Offline KV arithmetic

- [x] 54.1 Read installed Hipfire config, show full-window KV terms and separate actual device use, and verify offline sizing and failure paths. Verified the published Qwen3.5-9B MQ6 header and stubbed Docker inventory; comparison with live GPU usage remains an owner-host check.
