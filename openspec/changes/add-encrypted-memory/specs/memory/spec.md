# Spec Delta

## Purpose

People manage encrypted knowledge independently of the chat, provider and device that first contributed it.

## ADDED Requirements

### Requirement: People control their records independently of AI

An authorized person SHALL be able to create, search, categorize by topic and type, pin, edit, inspect sources and revisions, restore, forget and reset knowledge without a model, Worker or paid service. A correction creates a new current version. A restore cannot undo a forget.

#### Scenario: Make a correction offline from inference

- **WHEN** no model is configured and a user corrects a deployment port and pins the record
- **THEN** the corrected port is current on their next synchronized device, the old value remains historical and the activity identifies the edit

### Requirement: Portable knowledge stays private

Users SHALL be able to preview and import a versioned portable export into their own private space. Export requires explicit confirmation and excludes keys, grants, private source transcripts and processing state. Imports confer no authority, pin, approval or executable behavior.

#### Scenario: Import on a second installation

- **WHEN** a user previews a file containing valid notes, duplicates and malformed or oversized entries
- **THEN** Radium reports rejected entries and duplicates, imports only confirmed valid notes and never overwrites a correction silently

### Requirement: Only deliberate publication broadens access

Personal, workspace-private and Project-private records SHALL be creator-only. Only a confirmed preview of selected content may create a distinct shared copy for a workspace or explicit Project audience. Readers see only published material. Only authorized editors may revise it; only managers may change audience or delete shared records.

#### Scenario: Publish without sharing the private discussion

- **WHEN** a member publishes a decision from a private Project chat to two colleagues
- **THEN** they see the approved copy but not its private citation, author profile, past versions or derived private context; changing the original does not change the copy

#### Scenario: Independent copies are visible

- **WHEN** the author forgets the private original
- **THEN** Radium identifies separately published copies and offers authorized removal without silently deleting shared work

### Requirement: Changes converge without overwriting newer knowledge

Devices SHALL synchronize paged changes and deletions, recover missed notifications and reject edits against obsolete revisions. Repeating an identical acknowledged operation returns its outcome without another revision; reuse with different content fails.

#### Scenario: Lost response after commit

- **WHEN** a phone resends an edit after losing the acknowledgement
- **THEN** the library shows one edit; a different edit from a laptop based on the previous version returns a conflict with a reconciliation choice

### Requirement: Private edits survive a disconnect

An unlocked device SHALL allow search and queued edits of cached private records offline, distinguish local from confirmed saves and require online authorization for shared data. It SHALL recheck access and deletions before replay or disclosure outside the device.

#### Scenario: Offline copy meets deletion

- **WHEN** a laptop edits a cached note another device forgot before it reconnects
- **THEN** the deletion wins, the local copy disappears and no upload, recall or reindex restores it

### Requirement: Forget removes downstream knowledge

Forgetting an item or resetting a space SHALL immediately block its future use and remove affected revisions, candidates, indexes, summaries, snapshots and pending results. Automatic processing of the same evidence MUST NOT reconstruct it. Disabling use alone keeps records. Reset excludes prior history from automatic re-learning.

#### Scenario: Delete during processing

- **WHEN** a forgotten note appears in a pending summary, an old Session snapshot and an offline cache
- **THEN** the summary cannot commit, the next generation omits it and the cache is purged on reconnection; already delivered answers are not represented as erased

### Requirement: Source loss invalidates dependent knowledge

Deleted or inaccessible evidence SHALL be excluded from search and citation immediately. Withhold affected derived knowledge until reconciliation; drop unsupported automatic claims, retain independently supported facts only after revalidation, and detach broken references from manual notes.

#### Scenario: Two sources become one

- **WHEN** one of two supporting chats is deleted while every client is locked
- **THEN** no stale result can be recalled; on unlock only facts supported by the remaining chat return and a separately authored note survives without the deleted link
