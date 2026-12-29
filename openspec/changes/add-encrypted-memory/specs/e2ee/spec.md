# Spec Delta

## ADDED Requirements

### Requirement: Memory has independent encryption authority

Memory content, meaning, evidence, derived indexes, pending private edits, review outputs and snapshots SHALL persist only sealed to the appropriate audience. Neither the server nor Workers receive archive decryption keys. Recovery and rotation require verified identities, audience and current epochs independent of source chats.

#### Scenario: Another authorized device finishes review

- **WHEN** a phone recovers its identity after a desktop closes during processing
- **THEN** the phone can open the sealed result for its space, but a workspace owner outside that space, Worker and unrelated account cannot obtain a usable grant

#### Scenario: Stale or forged audience

- **WHEN** a removed reader replays an old grant or a client presents a recipient not bound to the current space
- **THEN** new writes and result delivery to that recipient fail; rotation excludes the reader from subsequent revisions
