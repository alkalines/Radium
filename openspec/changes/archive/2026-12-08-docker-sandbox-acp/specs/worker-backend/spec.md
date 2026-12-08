# Worker Backend — Delta

## ADDED Requirements

### Requirement: Sandbox capability is reported, never required

The Worker SHALL report Docker Sandboxes availability (present/absent and version, and whether a native sandbox kit is configured or the built-in default applies) beside its presence report and its ACP agent reports, based only on detecting the installed `sbx` CLI. Absence SHALL be a normal reported state that changes nothing for enrollment, presence, tasks, host chats, or host-backend agents, and detection MUST NOT install, update, sign in to, or download anything for Docker Sandboxes.

#### Scenario: Capability reported on connect

- **WHEN** a Worker with a supported `sbx` installed connects and reports presence and agent availability
- **THEN** the reports include sandbox available with its version, and sandbox-required definitions and chats become available on that Worker

#### Scenario: No sbx, Worker unaffected

- **WHEN** a Worker without `sbx` connects
- **THEN** it reports sandbox unavailable, enrolls/pairs/heartbeats normally, and its host-backend agents and chats keep running

#### Scenario: Too-old sbx is unavailable, not partially honoured

- **WHEN** the installed `sbx` predates the version the sandbox backend requires for explicit environment passing
- **THEN** the Worker reports sandbox unavailable with the fixed too-old reason and never passes credentials through an older mechanism

### Requirement: Sandboxes are Worker-owned child processes, not a new server surface

Sandbox creation, `sbx exec` attachment, and removal SHALL be executed locally by the Worker as owned child processes (bounded diagnostics, stop/timeout cleanup, no server credentials in argv beyond policy-allowed explicit env). This change SHALL add no inbound Worker listener, no downlink notice, and no server-side sandbox table or job.

#### Scenario: Server compromise cannot reach the sandbox directly

- **WHEN** the server relays ordinary ACP commands or sealed tasks for a sandboxed session
- **THEN** the Worker acts only via its existing verified ACP and sealed-task paths, and no new server-to-sandbox control channel exists to abuse

### Requirement: Native sealed tasks execute inside the sandbox when the chat selects it

When a native selection names sandbox execution, the Worker SHALL perform its file mutations and Bash inside a per-(chat, directory) sandbox mounted at the real path, SHALL refuse signed-target mismatches, and SHALL apply a preview only in its staging sandbox. Preview/path computation MAY stay host-side (it writes nothing). Sandbox Bash SHALL NOT retain shell state between calls. The sandbox SHALL be removed on idle expiry, backend flip, shutdown (best-effort), and startup cleanup.

#### Scenario: Sandboxed edit lands in the real folder and nowhere else

- **WHEN** the built-in harness applies an approved edit under sandbox execution
- **THEN** the mutation is performed inside the sandbox and is visible in the mounted directory on the host, and a Bash command in the same chat writing outside the mount leaves nothing on the host

#### Scenario: Preview and apply stay in one sandbox

- **WHEN** an edit is previewed and then applied under sandbox execution
- **THEN** both stages run against the same per-(chat, directory) sandbox, and an apply whose signed target differs from the preview's target is refused without writing

#### Scenario: Backend flip ends the old sandbox

- **WHEN** a chat flips from sandbox to host execution and its next task arrives under the host target
- **THEN** the Worker runs that task on the host as signed and removes the session's sandbox instead of leaving it running

### Requirement: No silent downgrade for native tasks either

When a native chat requires sandbox execution and the sandbox cannot be created, removed-and-recreated after a timeout, or reached, or its in-sandbox shell/tooling is missing, the sealed task SHALL fail with a fixed explicit code and no host execution SHALL occur for that call. Two distinct sandbox chats selecting the same directory SHALL NOT share a sandbox.

#### Scenario: Sandbox-required chat on a Worker that lost sbx

- **WHEN** the owner runs a sandbox-target chat whose Worker no longer reports a supported `sbx`
- **THEN** Worker tools fail with the fixed sandbox reason visible as tool results, the turn does not execute those calls on the host, and text-only generation is unaffected

#### Scenario: Host-target chats on the same Worker are unaffected

- **WHEN** the same Worker without `sbx` runs a host-target chat
- **THEN** its file and Bash tools execute on the host exactly as before this change
