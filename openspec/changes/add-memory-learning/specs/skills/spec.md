# Spec Delta

## ADDED Requirements

### Requirement: Generated packages are proposals, not permissions

Learning SHALL propose only instructions, references and inert templates in custom packages. Users approve the exact complete version before activation and separately confirm publication and destination activation. No generated change may add or modify executable resources, initiate execution, overwrite manual work, change permissions or install files.

#### Scenario: Revise a package containing a script

- **WHEN** review proposes a new troubleshooting reference and changed executable bytes
- **THEN** the executable change is rejected, the current package remains active and only a valid separately reviewed revision can replace it

#### Scenario: Share an approved procedure

- **WHEN** a user publishes an approved private procedure
- **THEN** the destination receives a separately reviewed copy without private evidence or implicit activation

### Requirement: Consolidation preserves originals

Consolidation SHALL require explicit approval of the complete replacement and every affected source revision within one authorized audience. Activation and supersession happen together or not at all. Keep originals recoverable. Reject stale decisions and require confirmation for rollback. Never combine audiences or silently omit resources.

#### Scenario: Merge related diagnostics

- **WHEN** an editor approves one checklist with separate references for multiple environments
- **THEN** only the replacement is active, originals remain linked and a confirmed undo can restore unchanged originals without running anything

#### Scenario: Concurrent change or lost response

- **WHEN** another device edits a source before approval or the approving device disconnects during commit
- **THEN** a stale review requires a fresh diff and retrying a committed merge cannot duplicate the replacement or partially archive sources

### Requirement: Housekeeping is reversible and limited

Manual mode SHALL make no background skill changes or suggestions. Assisted mode defaults to proposals only. Separately enabled automatic housekeeping may suppress exact generated duplicates while preserving a usable copy or archive generated originals with explicitly approved active successors. It SHALL never activate, publish, permanently delete or autonomously alter pinned, manual, imported, human-edited, published, system or Worker skills.

#### Scenario: Protect important procedures

- **WHEN** a rarely used pinned recovery skill and two identical eligible generated packages are reviewed with automatic housekeeping enabled
- **THEN** the recovery skill stays available, one duplicate remains visible and the suppression is explained and reversible

#### Scenario: Permanent deletion survives review

- **WHEN** a person deletes a package during a pending consolidation
- **THEN** the merge cannot commit and neither undo nor review of the same historical evidence recreates that package
