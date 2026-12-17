# Worker Backend spec delta

## ADDED Requirements

### Requirement: Explore subagents read under the parent standing grant

An explore subagent's sealed reads SHALL be authorised by the parent chat's standing owner Read grant extended to descendant subagent chats: the grant statement MAY name a `subagentParentChatId`, and the Worker SHALL accept a read for a child chat only when the sealed request's chat is a descendant of the granted parent (same Worker, directory, and tool scope in the signed statement). Reads outside that conjunction SHALL refuse exactly like an ungranted read.

#### Scenario: Descendant read under parent grant

- **WHEN** an explore subagent reads a file in the parent directory on the granted Worker
- **THEN** the read executes without any per-call prompt

#### Scenario: Grant does not leak to other chats

- **WHEN** a sealed read names a chat that is not a descendant of the granted parent
- **THEN** the Worker refuses it even on the same Worker and directory

### Requirement: General subagent writes need owner approval in the subagent view

A general subagent's edit, create, and bash calls SHALL require the same per-call owner-signed approval as a main turn, surfaced against the subagent chat (visible when the user enters the subagent Tab, and as a pending-approval state in the parent tray). An approval that expires unanswered SHALL fail that call and let the subagent continue; approval SHALL never be inherited, blanket-granted, or taken from the parent chat's earlier approvals.

#### Scenario: Approval is asked in the subagent

- **WHEN** a background general subagent requests a bash approval
- **THEN** the parent tray shows an awaiting-approval state and approving from the subagent view signs that exact input

#### Scenario: Unanswered approval fails the call only

- **WHEN** no approval arrives before expiry
- **THEN** the tool call returns a failure to the subagent and the run continues without that write
