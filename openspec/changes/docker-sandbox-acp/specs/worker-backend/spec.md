# Worker Backend — Delta

## ADDED Requirements

### Requirement: Sandbox capability is reported, never required

The Worker SHALL report Docker Sandboxes availability (present/absent and version) beside its ACP agent reports, based only on detecting the installed `sbx` CLI. Absence SHALL be a normal reported state that changes nothing for enrollment, presence, tasks, or host-backend agents, and detection MUST NOT install, update, sign in to, or download anything for Docker Sandboxes.

#### Scenario: Capability reported on connect

- **WHEN** a Worker with `sbx` 0.x installed connects and reports agent availability
- **THEN** the report includes sandbox available with its version, and definitions requiring it become spawnable on that Worker

#### Scenario: No sbx, Worker unaffected

- **WHEN** a Worker without `sbx` connects
- **THEN** it reports sandbox unavailable, enrolls/pairs/heartbeats normally, and its host-backend agents keep running

### Requirement: Sandboxes are Worker-owned child processes, not a new server surface

Sandbox creation, `sbx exec` attachment, and removal SHALL be executed locally by the Worker as owned child processes under the same lifecycle discipline as ACP agent processes (bounded diagnostics, stop/timeout cleanup, no server credentials in argv). This change SHALL add no inbound Worker listener, no downlink notice, and no server-side sandbox table or job; session lifecycle reaches the Worker through the existing ACP channels only.

#### Scenario: Server compromise cannot reach the sandbox directly

- **WHEN** the server relays ordinary ACP commands for a sandboxed session
- **THEN** the Worker acts only via its existing verified ACP command path, and no new server-to-sandbox control channel exists to abuse
