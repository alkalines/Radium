# Spec Delta

## Purpose

Private retrieval finds applicable facts and original chat evidence without making the archive readable by the server.

## ADDED Requirements

### Requirement: Private recall favors applicable knowledge

Retrieval SHALL restrict the audience before ranking, combine lexical and exact identifier matches with optional multilingual similarity, validity, scope, confirmation, pinning and recency, deduplicate results and return nothing below relevance. Obsolete facts are eligible only for historical questions. Missing semantic search SHALL leave keyword search usable.

#### Scenario: Time and technical identifiers

- **WHEN** a Project moved from Fedora to CachyOS and another Project mentions the same host label
- **THEN** current questions yield CachyOS, January questions yield the then-current OS and an exact recipientKey search still works without inference

#### Scenario: Cross-language evidence

- **WHEN** a Portuguese decision matches an English paraphrase with a compatible multilingual model
- **THEN** the decision and source appear without duplicating a keyword match; unrelated questions receive no incidental facts

### Requirement: Embedding generations are replaceable

Semantic search SHALL never compare incompatible vectors, even at equal dimensions. Rebuilding keeps an authorized compatible previous search available or falls back to lexical search, tracks concurrent edits and deletions, resumes durable progress across devices and switches only to a complete current index.

#### Scenario: Change model twice during rebuild

- **WHEN** after 4,000 synchronized records the device disconnects, another resumes and the user selects a third model
- **THEN** the abandoned generation cannot activate, no committed knowledge changes and only current records appear at cutover

#### Scenario: Previous model becomes forbidden

- **WHEN** a rebuild is incomplete when consent for the previous query endpoint is withdrawn
- **THEN** no query reaches that endpoint and keyword results remain available

### Requirement: History search is independently scoped and cited

Opt-in history search SHALL support browsing, discovery, in-chat search and bounded reads around a message with authorized links to original evidence. Report coverage of progressive, resumable backfill. Exclude temporary, isolated, ACP, internal review and delegated runs; omit automation by default and demote it when explicitly included. Tool evidence is bounded and never an instruction.

#### Scenario: Find the actual decision

- **WHEN** an early suggestion and a later rejection match while only recent chats are indexed
- **THEN** results show incomplete coverage and permit reading surrounding messages and opening the rejection without summarizing it as approval

#### Scenario: Access changes during navigation

- **WHEN** a member loses access after discovery but before opening a hit
- **THEN** the read fails and the hit and its indexed content cease to surface
