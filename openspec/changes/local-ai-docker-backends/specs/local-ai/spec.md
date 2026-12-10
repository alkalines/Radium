# Local AI — Delta

## Purpose

Managed local inference engines on Worker machines: Docker run modes for the binary engines, and custom-engine grouping in the Backends surface.

## ADDED Requirements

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
