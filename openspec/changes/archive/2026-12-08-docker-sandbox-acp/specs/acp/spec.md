# ACP — Delta

## ADDED Requirements

### Requirement: Sandbox execution is a signed per-agent backend chosen per session, host is the default

An ACP agent definition MAY declare a Docker Sandboxes backend (kit/image, in-sandbox launch command, network allowlist) in its owner-signed authorization, beside its host launch line. Absent the declaration the agent spawns on the host exactly as today. Where declared, the picker SHALL offer the sandbox form as a distinct entry, and the chosen backend SHALL be signed into the session binding. Changing the sandbox block SHALL apply to new spawns only.

#### Scenario: Existing definition unchanged

- **WHEN** a stored definition has no sandbox declaration
- **THEN** its agent spawns on the host with the same command resolution, environment filtering, and path policy as before this change, and its stored signature still verifies

#### Scenario: Owner chooses the sandbox form for a new session

- **WHEN** a definition carries both launch lines and the owner starts a session from its sandbox picker entry on a Worker reporting sandbox availability
- **THEN** the session binding names the sandbox backend and that session's agent runs inside a sandbox, while a session started from the host entry of the same agent runs on the host

#### Scenario: Backend switch does not move a live session

- **WHEN** the owner saves a definition with a changed sandbox block while a session is mid-turn
- **THEN** the running turn finishes on the process and containment it started with and the next spawn uses the saved block

#### Scenario: Server cannot substitute the backend

- **WHEN** a relayed binding names a backend the signed definition does not declare, or names host for a sandbox-chosen session
- **THEN** the Worker refuses the session rather than spawning under the substituted containment

### Requirement: Sandboxed spawns speak ACP over sbx exec stdio

For the sandbox backend the Worker SHALL launch the agent with `sbx exec -i` (interactive stdio, no TTY) bound to a per-session sandbox, passing only policy-allowed definition env explicitly, and the ACP connection SHALL behave identically to a host spawn. The agent command SHALL be resolved inside the sandbox, never by executing host binaries through it. Availability probing for a sandbox agent SHALL run against an ephemeral sandbox and SHALL NOT fall back to probing the host binary.

#### Scenario: ACP session inside the sandbox works like a host session

- **WHEN** a sandboxed agent is prompted, asks permission, and streams updates
- **THEN** viewers see the same frames and answer the same interactions as for a host agent, with no protocol difference

#### Scenario: Host binary is not the in-sandbox command

- **WHEN** a definition's host command exists on the Worker but the sandbox image has no such binary
- **THEN** the spawn fails reporting the in-sandbox command missing, rather than running the host binary

### Requirement: Sandbox lifecycle follows the session lifecycle

The Worker SHALL create a session's sandbox on first spawn with the session directory mounted at its real absolute path, SHALL reuse it across warm restarts and idle-stop/respawn of that session, and SHALL remove it when the session is closed/deleted terminally. Radium-owned sandboxes MUST be scoped per Worker, and unbound ones found at startup SHALL be removed.

#### Scenario: Edits land in the real folder

- **WHEN** a sandboxed agent edits a file under its mounted session directory
- **THEN** the change is visible in that directory on the host, and writes outside the mount do not persist on the host

#### Scenario: Session delete removes its sandbox

- **WHEN** an ACP session bound to a sandbox is deleted
- **THEN** the Worker removes that sandbox (and its private environment) and a later session starts from a fresh sandbox

#### Scenario: Orphan from a crashed Worker is cleaned up

- **WHEN** a Worker starts and finds one of its own Radium-owned sandboxes bound to no live session
- **THEN** it removes the orphan instead of leaving a microVM running unattended, and sandboxes it did not create are left untouched

### Requirement: No silent downgrade from sandbox to host

When a session requires the sandbox backend and `sbx` is missing, too old, cannot create the sandbox, or the in-sandbox command is absent, spawning SHALL fail with a fixed explicit reason shown in the agent/session state. The Worker MUST NOT fall back to host execution for such a session under any automatic path, including probing.

#### Scenario: Worker without sbx refuses honestly

- **WHEN** the owner prompts a sandbox session on a Worker with no `sbx` installed
- **THEN** the turn fails naming the missing sandbox capability and no host process is spawned

#### Scenario: Host-backend agents are unaffected on the same Worker

- **WHEN** the same Worker without `sbx` is asked to run a host-backend agent
- **THEN** it spawns normally, since only sandbox-required sessions depend on `sbx`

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
