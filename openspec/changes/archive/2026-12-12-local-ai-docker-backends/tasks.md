# Tasks: Docker run modes for every backend; custom grouping in Backends

## 1. Contracts and package types

- [x] 1.1 Contracts: `runMode` (`"binary" | "docker"`) and optional `image` on the Ollama and Hipfire tuning profiles; older profiles parse unchanged
- [x] 1.2 Package types mirror the fields on the Ollama/Hipfire profile variants; install/uninstall requests gain optional `runMode`

## 2. Ollama Docker mode (`packages/local-ai`)

- [x] 2.1 Docker serving: `radium-ollama` container recipe (image by vendor with profile override, loopback publish, volume vs store-root bind, generic GPU token through the shared runner) behind ensure-serving for start/load; container stop for engine stop
- [x] 2.2 Detection fallback: Docker-reachable reports Ollama available when neither service nor binary exists
- [x] 2.3 Install/uninstall in Docker mode pull/remove image (and container) through the shared install helper; binary mode unchanged; named-volume store reports engine-managed
- [x] 2.4 Presence-based detection for vLLM, Ollama, and Hipfire (owner-reported false available): available only with service/binary/container/pulled image; Docker alone reads not-installed with Install offered

## 3. Hipfire Docker mode (`packages/local-ai`)

- [x] 3.1 Docker serving: `radium-hipfire` container recipe (published image with override, `/dev/kfd`+`/dev/dri`+groups+seccomp, loopback publish to the daemon port, models/config/kernels volumes or store-root bind) behind ensure-serving
- [x] 3.2 Pull/remove execute inside the container in Docker mode; list/detect keep HTTP-first behavior; detection gains the Docker-reachable fallback
- [x] 3.3 Install/uninstall in Docker mode pull/remove image (and container), volumes untouched; binary mode unchanged

## 4. Worker and CLI plumbing

- [x] 4.1 Worker host profile translation carries `runMode`/`image`; install/uninstall fill `runMode` from the stored profile
- [x] 4.2 Host-local CLI: `--mode docker|binary` on start/install/uninstall for Ollama/Hipfire

## 5. Web surface

- [x] 5.1 Add the shadcn Accordion component (`bunx shadcn add accordion`, imports rewritten to `@/lib/utils` per repo rule)
- [x] 5.2 Backends dialog: partition custom entries by backend availability and render each non-empty group under its accordion inside the Worker group; standard rows unchanged
- [x] 5.3 Configure forms offer run mode (and Docker image override) for Ollama/Hipfire in engine and model scopes; install hints and sudo gating account for Docker mode
- [x] 5.4 Install pop-up asks Docker-or-Binary for Ollama/Hipfire (defaulting to the saved mode): the choice rides the sealed install payload and, when changed, is saved as the engine defaults first

## 6. Tests and verification

- [x] 6.1 Stub-Docker argv tests: Ollama launch (image by vendor, volume vs bind, port), Hipfire launch (devices/groups/seccomp/volumes/env), exec pull/remove, install/uninstall per mode; existing binary-mode suites stay green as the unchanged-default proof
- [x] 6.2 Contracts/worker tests: new profile fields validate and translate; host fills install/uninstall mode from stored profile
- [x] 6.3 Web tests: partition helper (available/unavailable/empty), build passes
- [x] 6.4 `openspec validate --all --strict`; package typechecks; targeted lint/format; real GPU container runs (Ollama NVIDIA/ROCm, Hipfire on AMD) remain owner-hardware checks (owner validated all AI backends)
- [x] 6.5 Owner-hardware follow-up: pulls whose resolved format the target backend cannot serve refuse `LOCAL_AI_UNSUPPORTED` before any download/exec (custom-image exempt), Hipfire's unknown-model refusal maps to unsupported instead of a download failure, Hipfire listing reads CLI JSON (`list -j`, host binary or container exec) so models carry byte sizes for footprint estimates, and Hipfire remove passes `-y` (upstream `rm` otherwise reads the Worker's closed stdin as "cancelled" and exits 0 deleting nothing)
- [x] 6.6 Owner-hardware follow-up: Hipfire residency is daemon truth — listing overlays `/health` (resident/loading model, served `n_ctx`; daemon-down reads unloaded, undetailed health leaves unknown), and load waits out an in-flight load of the target or switches residency with a one-token chat probe (404 → unsupported, 503/unreachable → unavailable)
