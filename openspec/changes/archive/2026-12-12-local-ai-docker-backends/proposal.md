# Proposal: every backend runnable in Docker; custom engines grouped in the Backends list

## Why

Two of the five local-AI backends can only be driven as host binaries: Ollama runs as an external service, a user-space binary Radium installs, or an owned `ollama serve` child, and Hipfire as a host binary plus an owned daemon child. An owner who standardizes on containers — or whose machine has Docker but no such binaries — cannot run those engines through Radium at all, even though both ship official container images (Ollama `ollama/ollama` with a `:rocm` AMD variant; Hipfire `ghcr.io/warpfront/hipfire`). Separately, the Backends pop-up lists every custom-image declaration and not-yet-pulled preset as flat rows beside the five engine rows, so a Worker with several customs reads as one undifferentiated list; the owner asked for the custom family to be tucked away, split by whether the custom machinery is usable on that Worker.

## What Changes

- **Ollama gains a Docker run mode** beside its existing binary/service modes: Radium manages one loopback-published `radium-ollama` container from the official image (the `:rocm` variant on detected AMD hardware), with models in a named volume or a bind-mounted store root, started/stopped as part of load/unload/start/stop. The binary and external-service paths are unchanged and remain the default.
- **Hipfire gains a Docker run mode** beside its binary mode: one loopback-published `radium-hipfire` container from its published image with the ROCm device passthrough its container docs require (`/dev/kfd`, `/dev/dri`, video/render groups), models/config/kernel caches in named volumes or a bind-mounted store root, and pull/remove executed inside the container. Its `install` in Docker mode pulls the image; binary mode keeps today's instructions-only install.
- The choice is a tuning-profile field (`runMode: "binary" | "docker"`, plus an optional `image` override) on the Ollama and Hipfire profiles, settable in the existing Configure forms and the host-local CLI, defaulting to binary so existing profiles behave identically. Detection for both engines — and vLLM's, tightened in this change — reports available only when the engine is actually present (service, binary, container, or pulled image), never on Docker's say-so alone; and the Install pop-up asks Docker-or-Binary for Ollama/Hipfire, defaulting to the saved choice. Docker Model Runner and custom images are already Docker-backed and do not change.
- **Backends pop-up grouping**: custom-image entries leave the flat list and sit under two accordions per Worker — "Custom engines — available" and "Custom engines — unavailable" — split by whether the Worker reports the custom-image backend available (Docker mechanics reachable) or not. Each accordion renders only when its group is non-empty; standard engine rows stay flat as today.

## Out of Scope

- The in-flight error-detail work (bounded engine-output excerpts on failures) is a separate session's change and is not a dependency of this one; the two are independent and neither builds on the other's text.
- Choosing or switching run modes automatically, migrating models between a binary store and a Docker volume, and relocating a Docker-mode store: volumes stay engine-managed, a bind-mounted store root remains the shared-store option, and switching modes means the other mode's store starts empty.
- A general container manager (arbitrary images, compose stacks, log following): the two new modes are fixed recipes over the existing shared Docker runner, like vLLM and custom images already are.
- Changing DMR serving, vLLM, or custom-image launches, and the Hipfire adapter's inferred CLI spellings or default port.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `local-ai`: Ollama and Hipfire SHALL each be runnable in Docker as a Radium-managed container beside their binary modes, selected by profile; the Backends surface SHALL group custom-image entries under available/unavailable accordions that render only when non-empty.

## Impact

- `packages/local-ai`: Ollama and Hipfire adapters gain Docker serving through the shared runner (container lifecycle, image selection, volumes, exec-based pull/remove for Hipfire); `types.ts` profiles and install/uninstall requests gain the mode.
- `packages/contracts/src/local-ai/profiles.ts`: `runMode`/`image` on the Ollama and Hipfire tuning profiles (optional; older profiles parse unchanged).
- `packages/worker/src/local-ai/`: profile translation carries the new fields; install/uninstall derive the mode from the stored profile.
- `apps/web`: shadcn Accordion added; Backends dialog groups customs; Configure forms offer the run-mode choice for Ollama/Hipfire; install hints/sudo gating account for Docker mode.
- Verification is stub-Docker based (argv assertions) plus the web grouping tests; real GPU container runs (Ollama ROCm/NVIDIA, Hipfire on AMD) remain owner-hardware checks.
