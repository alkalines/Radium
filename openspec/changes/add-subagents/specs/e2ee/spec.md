# E2EE spec delta

## ADDED Requirements

### Requirement: Every chat is end-to-end encrypted from creation, including server-spawned subagents

A subagent chat SHALL be created already encrypted: the server generates the chat keypair, seals all content to its public key from the first message, and stores the seed only as custody wraps to the parent chat creator's identity key (and, for workspace-scope parents, the workspace member key). A provisional subagent epoch SHALL be marked provisional with its parent linkage; no plaintext subagent content SHALL be stored at any point.

#### Scenario: Subagent content is never stored plaintext

- **WHEN** a subagent turn finishes
- **THEN** its messages, reasoning, and tool results exist at rest only as sealed envelopes under the subagent chat key

#### Scenario: Provisional key is creator-only custody

- **WHEN** a personal parent chat spawns a subagent
- **THEN** the only custody wrap is to the parent creator's identity and no other user can open the subagent chat before binding

### Requirement: Provisional subagent chats bind lazily on first open

Any client that can unwrap the custody seed (the creator, or a workspace member for workspace scope) SHALL, on opening a provisional subagent chat, perform the normal bind: sign the binding for the current audience, rewrap to that audience, and rotate to the bound epoch, after which the chat is indistinguishable from a client-created chat. Binding SHALL be serialized on the workspace row like every key write, and until binding the audience SHALL be exactly the custody holders.

#### Scenario: First open binds the subagent

- **WHEN** the creator opens a freshly spawned subagent chat in a Tab
- **THEN** the chat becomes a bound epoch-2 chat with wraps covering exactly its scope audience and history remains readable

#### Scenario: Concurrent opens bind once

- **WHEN** two Tabs of the creator open the same provisional subagent concurrently
- **THEN** exactly one binding lands and the other Tab continues on the bound epoch without data loss
