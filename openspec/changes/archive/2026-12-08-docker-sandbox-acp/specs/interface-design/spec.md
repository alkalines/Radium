# Interface Design — Delta

## ADDED Requirements

### Requirement: The Agent picker offers sandbox forms only where defined and available

The Agent list SHALL show a `<Name> · Sandbox` entry for each ACP definition declaring a sandbox backend (plus Gateway+sandbox only where offered), distinct from the host entry. Entries the chosen Worker cannot honour SHALL be labelled unavailable with the fixed reason, never enabled as host-equivalent. The built-in entry is unchanged.

#### Scenario: Sandbox entry appears only for sandbox-capable definitions

- **WHEN** an agent definition declares a sandbox backend and the owner opens the Agent list for a draft
- **THEN** both the plain entry and the `· Sandbox` entry appear, and host-only definitions show no sandbox entry

#### Scenario: Unavailable sandbox entry says why

- **WHEN** the chosen Worker reports no supported `sbx` and the owner views the Agent list
- **THEN** sandbox entries are labelled unavailable naming the missing capability, and selecting one is not silently replaced by the host entry

### Requirement: The Worker section carries the native execution target

For a built-in draft or saved chat, the Worker section SHALL offer Host / Sandbox beside the Worker choice; Sandbox SHALL be labelled unavailable when no Worker is picked or the Worker reports no supported sandbox. The choice stages in the draft selection, persists on the chat, restores/discards with other draft choices, and is server-read for saved chats. ACP sessions show no target choice.

#### Scenario: Draft choice survives reload, workspace switch discards it

- **WHEN** the owner picks a Worker with Sandbox execution in a New session, reloads, then switches workspace
- **THEN** the draft still shows Sandbox after reload and no longer shows it after the switch

#### Scenario: Saved native chat flips between turns

- **WHEN** the owner changes the execution target in a saved built-in chat's Session controls
- **THEN** the new target applies from the next turn and the Session context reflects the Worker as before, with no Project or Agent change

### Requirement: Containment copy matches the signed backend

Approval prompts and picker labels SHALL state the containment the signed selection actually promises: sandbox execution as inside a Docker Sandbox on the named Worker, host execution as on the Worker host under path-policy confinement (explicitly not a sandbox). A Read-grant confirmation for a sandbox target SHALL name the sandbox. Copy SHALL NOT describe host tools, sandbox Bash state retention, or preview computation in terms the backend does not provide.

#### Scenario: Approval names the sandbox

- **WHEN** a Bash approval is presented for a sandbox-target chat
- **THEN** the prompt states the command runs inside a sandbox on that Worker, and the same prompt for a host-target chat states it runs on the host and is not sandboxed
