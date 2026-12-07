# ACP — Delta

## ADDED Requirements

### Requirement: Sandbox execution is a signed per-agent backend, host is the default

An ACP agent definition MAY declare a Docker Sandboxes backend (kit/image reference, in-sandbox ACP launch command, network allowlist) inside the same owner-signed authorization as the rest of the definition. Absent the declaration, the agent SHALL spawn on the host exactly as today. Changing a definition's backend SHALL apply to new spawns only; a live session finishes on the process and containment it started with.

#### Scenario: Existing definition unchanged

- **WHEN** a stored definition has no sandbox declaration
- **THEN** its agent spawns on the host with the same command resolution, environment filtering, and path policy as before this change

#### Scenario: Backend switch does not move a live session

- **WHEN** the owner saves a definition with the sandbox backend while a session is mid-turn on the host
- **THEN** the running turn finishes on the host process and the next spawn uses the sandbox

### Requirement: Sandboxed spawns speak ACP over sbx exec stdio

For the sandbox backend the Worker SHALL launch the agent with `sbx exec -i` (interactive stdio, no TTY) bound to a per-session sandbox, and the ACP connection SHALL behave identically to a host spawn. The agent command SHALL be resolved inside the sandbox, never by executing host binaries through it.

#### Scenario: ACP session inside the sandbox works like a host session

- **WHEN** a sandboxed agent is prompted, asks permission, and streams updates
- **THEN** viewers see the same frames and answer the same interactions as for a host agent, with no protocol difference

#### Scenario: Host binary is not the in-sandbox command

- **WHEN** a definition's host command exists on the Worker but the sandbox image has no such binary
- **THEN** the spawn fails reporting the in-sandbox command missing, rather than running the host binary

### Requirement: Sandbox lifecycle follows the session lifecycle

The Worker SHALL create a session's sandbox on first spawn with the session directory mounted at its real absolute path so edits land in the project folder, SHALL reuse it across warm restarts and idle-stop/respawn of that session, and SHALL remove it when the session is closed/deleted terminally. Sandboxes the Worker created MUST be identifiable as Radium-owned, and unbound Radium-owned sandboxes found at startup SHALL be removed rather than left running.

#### Scenario: Edits land in the real folder

- **WHEN** a sandboxed agent edits a file under its mounted session directory
- **THEN** the change is visible in that directory on the host, and writes outside the mount do not persist on the host

#### Scenario: Session delete removes its sandbox

- **WHEN** an ACP session bound to a sandbox is deleted
- **THEN** the Worker removes that sandbox (and its private environment) and a later session starts from a fresh sandbox

#### Scenario: Orphan from a crashed Worker is cleaned up

- **WHEN** a Worker starts and finds a Radium-owned sandbox bound to no live session
- **THEN** it removes the orphan instead of leaving a microVM running unattended

### Requirement: No silent downgrade from sandbox to host

When a definition requires the sandbox backend and `sbx` is missing, too old, cannot create the sandbox, or the in-sandbox command is absent, spawning SHALL fail with a fixed explicit reason shown in the agent/session state. The Worker MUST NOT fall back to host execution for such a definition under any automatic path.

#### Scenario: Worker without sbx refuses honestly

- **WHEN** the owner prompts a sandbox-required agent on a Worker with no `sbx` installed
- **THEN** the turn fails naming the missing sandbox capability and no host process is spawned

#### Scenario: Host-backend agents are unaffected on the same Worker

- **WHEN** the same Worker without `sbx` is asked to run a host-backend agent
- **THEN** it spawns normally, since only sandbox-required definitions depend on `sbx`

### Requirement: Host credentials never enter the sandbox

For the sandbox backend the Worker SHALL NOT place its identity keys, access tokens, `RADIUM_*` values, or the Worker Gateway key into the sandbox environment or launch arguments. A Gateway-profile sandboxed agent SHALL reach the Gateway only through the sandbox credential binding/network policy the definition declares, or fail explicitly; sandbox network access SHALL default to deny with only definition-allowed hosts reachable.

#### Scenario: Gateway key stays on the host

- **WHEN** a Gateway-profile agent runs sandboxed
- **THEN** the key value is not present in the sandbox environment, and the agent either authenticates via the declared binding or the spawn fails with a fixed reason

#### Scenario: Denied network stays denied

- **WHEN** a sandboxed agent tries to reach a host its definition did not allow
- **THEN** the sandbox network policy blocks it and the blockage is visible as a connection failure, not routed around

### Requirement: The host backend is never called a sandbox

Host-backend execution SHALL be described (settings, reports, docs) as running on the Worker host under path-policy confinement to the session directory — explicitly not an OS sandbox — wherever the backend is shown. Only the Docker Sandboxes backend MAY be labelled sandboxed, and then only for sessions actually running inside one.

#### Scenario: Honest labelling in settings

- **WHEN** the owner views an agent configured for host execution
- **THEN** the UI states it runs on the host (not sandboxed), and does not offer it the sandbox's isolation claims
