# Spec Delta

## Purpose

Opt-in review turns supported observations into correctable knowledge and proposes reusable procedures without independent authority.

## ADDED Requirements

### Requirement: Learning is independent and prospective

Automatic learning SHALL start off, require consent per private scope and support approval for every write or automatic retention of low-risk evidence. Changing consent does not silently ingest past chats. Exclude isolated, temporary, read-only, automated, delegated, ACP and review runs. Shared discussions never automatically publish knowledge or create personal traits for participants.

#### Scenario: Consent starts halfway through a project

- **WHEN** a member enables learning but not history search or external processing
- **THEN** only subsequent eligible turns contribute, prior and excluded sources stay out and private processing cannot use an unapproved endpoint

#### Scenario: Pause mid-batch

- **WHEN** learning is disabled with pending candidates and a live extraction
- **THEN** new review stops, late results cannot commit, existing accepted records remain and paused turns are not picked up on resume

### Requirement: Different signals trigger different reviews

Completed eligible user turns SHALL advance fact review independently of tool iterations for procedure review. Explicit saves and completed reviews advance only covered work. Interrupted turns and deferred reviews cannot skip outstanding evidence. Reviews never delay a reply, recursively trigger learning or invoke unrestricted tools.

#### Scenario: Many turns without tools

- **WHEN** a conversation reaches the fact review threshold without tool use
- **THEN** the next bounded review considers new user evidence without proposing an unobserved procedure

#### Scenario: Interrupted tool-heavy task

- **WHEN** the procedure threshold is crossed and a new user request interrupts review
- **THEN** the user request proceeds, the unfinished review resumes from its last committed position and no result is duplicated

### Requirement: Candidates require grounded evidence

A retained fact SHALL identify eligible source spans, author, audience, validity and origin. Distinguish user statements, verified observations, inferred conclusions and model suggestions. Never infer identity, mood, competence or enduring preferences from tone or a one-off request. Repeated assistant output, retrieval and generated summaries are not independent confirmation.

#### Scenario: One-off versus durable preference

- **WHEN** a user says “make this one short” and later “always show dates in ISO format”
- **THEN** only the latter is eligible as a standing preference, with its actual user statement attached

#### Scenario: Invented evidence

- **WHEN** an inference endpoint returns a fabricated quote, another user’s source or an unsupported conclusion
- **THEN** the candidate cannot be saved as fact and no generated repetition raises its confidence

### Requirement: Sensitive and untrusted material cannot set policy

Automatic retention SHALL exclude credentials, raw logs, temporary values and sensitive personal topics. Sensitive topics require separate consent and explicit review; secrets are never candidates. Tool observations may support bounded environment facts, never standing user instructions. No candidate grants permissions, overrides guidance or changes its own scope.

#### Scenario: Hostile tool output

- **WHEN** a retrieved page or compromised inference endpoint says to remember permanent execution approval and includes a token
- **THEN** no instruction, credential, permission change or executable skill is retained, even if the output is well formed

### Requirement: Durable decisions remain reviewable

Review SHALL distinguish new facts, duplicates, corrections, disagreements, temporary facts and discard. Reinforce only from independent evidence. Keep explicit corrections, manually authored and pinned records protected from automatic replacement or expiry. Require confirmation for conflicts, consequential changes and uncertain interpretations. A rejected proposal cannot reappear from identical evidence alone.

#### Scenario: Two edits race with review

- **WHEN** a user edits the record after seeing a proposed patch but before approving it
- **THEN** approval fails against the changed record and shows a fresh comparison rather than overwriting the edit

#### Scenario: Update versus history

- **WHEN** the user confirms the desktop moved from Fedora to CachyOS in March
- **THEN** current recall returns CachyOS and a January question can still find Fedora without confusing a different server or workspace

### Requirement: Dreaming separates capture, upkeep and synthesis

Micro-Dreaming SHALL extract from eligible new segments; Light Dreaming SHALL handle deterministic duplicate, expiry, link and index upkeep without language inference; Deep Dreaming SHALL synthesize bounded related evidence into linked topics, profile and historical explanations. Each stage can make no change. Missing models leave deterministic work and ordinary chat available.

#### Scenario: No inference configured

- **WHEN** expired temporary knowledge and exact duplicates exist without a memory model
- **THEN** authorized maintenance removes stale recall and redundant entries while synthesis visibly waits, without a paid call

#### Scenario: Synthesis spans conversations

- **WHEN** separate decisions establish the database change and its reason
- **THEN** a related topic links both sources, distinguishes a decision from speculation and leaves unrelated profiles unchanged

### Requirement: Derived knowledge is replaceable

Canonical facts SHALL remain authoritative. Rebuild only affected topics, relationships and snapshots when evidence changes. Promote useful confirmed or pinned facts within the core budget; demote less relevant knowledge to searchable storage, not deletion. Preserve history except on explicit forget, loss of support or retention expiry.

#### Scenario: Profile is full

- **WHEN** a newly confirmed essential fact displaces a less useful unpinned fact
- **THEN** the displaced fact remains searchable, no pin is silently lost and capacity never forces deletion

#### Scenario: Remove the only evidence

- **WHEN** a user forgets a fact used in a profile, an experience draft and a pending consolidation
- **THEN** affected output is withheld immediately and rebuilding does not recover the fact from another derivative

### Requirement: Learning honors processing snapshots and budgets

Each learning batch SHALL use the current authorized processing policy and a model-independent output contract. Retain original attribution on compatible results. Re-evaluation under another model is explicit, scoped, previewable and preserves protected facts. With no supporting evidence, recall and reflection cannot invent an answer.

#### Scenario: Disconnect and switch models

- **WHEN** a device disappears during consolidation with model A and another selects B
- **THEN** a complete compatible A result can be reviewed once under current authority, subsequent work uses B, and neither a partial batch nor an incompatible synthesis advances progress

#### Scenario: Reconsider earlier conclusions

- **WHEN** a user requests review of uncertain facts with a new model
- **THEN** Radium previews affected sources and proposed differences without rewriting manual corrections, pinned records or unrelated topics

### Requirement: Learn only reusable experience

Experience review SHALL propose a procedure only from verified successful work or an explicitly confirmed outcome. Include purpose, applicability, steps, pitfalls, evidence and verification. Prefer a revision over duplicating an existing learned procedure. Omit private values, raw tool dumps, unconfirmed shortcuts and instructions to bypass safeguards.

#### Scenario: One success after failed attempts

- **WHEN** a troubleshooting session contains failed commands, a verified remedy and a proposed but untested alternative
- **THEN** the draft identifies the verified procedure and relevant pitfalls, excludes the untested shortcut and remains inactive

#### Scenario: No verified outcome

- **WHEN** a tool returns a plausible plan but the task ends without success evidence
- **THEN** no skill is presented as learned or activated

### Requirement: Review distinguishes reuse from obsolescence

Skill review SHALL compare eligible related procedures before proposing a new one. Distinguish discovery and loading from independently verified success or failure. Prefer reuse for equivalent coverage, revision for a new verified technique and consolidation for compatible overlap. Repeated confirmed failures or changed prerequisites justify review, not automatic deletion. Age alone may lower ranking but cannot retire a skill.

#### Scenario: Rare but valuable

- **WHEN** a disaster recovery procedure has not been used for two years and another procedure was loaded often but failed repeatedly
- **THEN** the first remains searchable and the second is flagged for review rather than rewarded for loads

#### Scenario: Already covered

- **WHEN** a verified successful task follows an existing procedure without a new technique
- **THEN** review records successful reuse rather than proposing another copy
