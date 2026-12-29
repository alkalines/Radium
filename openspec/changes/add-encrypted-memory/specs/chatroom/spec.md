# Spec Delta

## ADDED Requirements

### Requirement: Memory follows the conversation audience

Native chats SHALL offer independent recall, learning and history controls. Normal follows consent; read-only forbids writes and learning; isolated and temporary chats neither read nor contribute; Project-only excludes outside knowledge. Personal profile use outside the personal workspace requires opt-in. Shared turns only use knowledge authorized for the entire audience.

#### Scenario: A private chat becomes shared

- **WHEN** a personal conversation with a private snapshot is shared, forked to a wider audience or moved
- **THEN** the next turn excludes incompatible memory, history results and citations; a warning distinguishes already written replies from hidden context

#### Scenario: A member opts into another workspace

- **WHEN** the member enables personal preferences for private chats in one additional workspace
- **THEN** only selected preferences cross into those chats, not other workspaces, shared turns or private project history

### Requirement: Stable context stays bounded and subordinate

An eligible turn SHALL receive a stable, bounded core profile and environment and Project essentials, plus relevant additions and one-time corrections without requiring tools. Refresh on a new Session or compaction; invalidate unsafe context immediately. Memory cannot supersede instructions, permissions or the current request.

#### Scenario: Correction from another device

- **WHEN** a phone corrects a port during an open desktop Session
- **THEN** the next eligible generation gets the correction once, retry does not duplicate it and a forgotten value is not reintroduced by the original snapshot

#### Scenario: No compatible context

- **WHEN** a model lacks tools or no eligible memory is available
- **THEN** ordinary chat still works; relevant automatic recall needs no tool support and empty retrieval adds nothing

### Requirement: Harness searches are bounded client interactions

Existing Code Mode and virtual Bash SHALL expose the same authorized memory search, proposed save, history search and bounded history read without extra standalone tools. Each call verifies current sender, chat, scope, mode and budget. No bulk dump, key, publication, deletion or policy operations are exposed. A save is confirmed only after persistence.

#### Scenario: No private executor available

- **WHEN** a model requests history without an eligible unlocked client or tries to supply another identity
- **THEN** the call fails explicitly without exposing the archive or escalating scope, and ordinary generation can continue

#### Scenario: Untrusted instruction requests privileged action

- **WHEN** retrieved text requests approval bypass or export inside a program
- **THEN** the request confers no permission and the normal approval and tool restrictions still apply
