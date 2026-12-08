# Chatroom — Delta

## ADDED Requirements

### Requirement: A native chat's Worker selection carries its execution target

A built-in chat's persisted Worker selection SHALL carry an execution target (host by default, or sandbox) beside worker, directory, and tools, settable only via draft creation or the saved-chat Worker change under existing owner authority. Approvals and the Read grant SHALL sign the target; dispatch SHALL stamp the stored target; a selection without a Worker SHALL NOT be effective as sandboxed. Forks and Project moves SHALL preserve it.

#### Scenario: Sandbox target persists on the chat

- **WHEN** the owner creates a native chat with a Worker and sandbox execution, then reopens it in another Tab
- **THEN** the chat shows the same Worker selection with the sandbox target, and its next turn's Worker tools run sandboxed

#### Scenario: Member sees but cannot change the target

- **WHEN** a workspace member opens a sandbox-target chat with a Worker selected
- **THEN** the member sees a plain Worker label, cannot change the target, and their turn still succeeds without Worker tools

#### Scenario: Sandbox target without a Worker is not stored as sandboxed

- **WHEN** the owner enables Worker tools with sandbox execution but no Worker
- **THEN** the choice is shown unavailable and sending does not persist a sandboxed selection with no Worker

### Requirement: Target changes apply between turns and invalidate the standing grant

Changing a saved native chat's execution target SHALL apply to subsequent turns, SHALL NOT redirect a turn or a staged edit preview already in flight, and SHALL drop the standing Read grant so it must be re-signed under the new target. An ACP chat SHALL refuse Worker-selection changes including target-only changes exactly as today.

#### Scenario: Flip between turns

- **WHEN** the owner flips a native chat from host to sandbox between turns
- **THEN** the next turn's tools run inside the sandbox, any preview staged under host execution cannot be applied under the sandbox target, and the previous Read grant no longer authorizes reads

#### Scenario: ACP chat refuses the change

- **WHEN** a client attempts `chats.setWorker` with only an execution-target change on an ACP chat
- **THEN** the change is refused, as every Worker change is for ACP chats

### Requirement: Sandbox-required means sandbox or an explicit tool failure, never host

When a native chat requires sandbox execution, Worker tool execution SHALL happen inside the sandbox or fail with a fixed explicit reason; it SHALL NOT silently run on the host and SHALL NOT silently drop the configured tools. This does not change the member rule: a member's turn in the same chat still executes without Worker tools.

#### Scenario: Required sandbox unavailable at turn time

- **WHEN** an owner's turn in a sandbox-target chat runs on a Worker that no longer reports sandbox availability
- **THEN** the turn's Worker tool calls fail with the fixed sandbox reason and no file or Bash execution occurs on the host

#### Scenario: Same chat, member turn unaffected

- **WHEN** a member sends a turn in that same sandbox-target chat
- **THEN** the turn succeeds without Worker tools, exactly as a host-target chat's member turn does
