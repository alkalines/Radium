# Spec Delta

## ADDED Requirements

### Requirement: Learning Journey explains change and control

The Library SHALL show a chronological, filterable history of saves, corrections, merges, expiry, promotion, demotion, rejections and skill proposals, approvals, use and rollback. Show authorized sources, reasons, time, model, processing location, cost and before/after changes where available. Removed content cannot be recovered from activity.

#### Scenario: Investigate a synthesis

- **WHEN** a user opens a merged topic from Learning Journey
- **THEN** they can inspect supporting chats, distinguish inference from confirmation, correct the result or forget it and see dependent changes without opening unauthorized sources

### Requirement: Review controls separate learning from recall

Settings SHALL expose per-scope learning, review mode, sensitive consent, skill suggestions, processing limits, pause, process pending and explicit re-evaluation independently of recall. Pending reviews show a full diff, evidence and destination with accept, edit or reject. A queued proposal is never labeled saved or active.

#### Scenario: Review on a different device

- **WHEN** a user opens a pending learned procedure after reconnecting
- **THEN** the latest authorized preview shows the procedure, evidence, applicability and requested audience; rejection leaves the current catalog unchanged

### Requirement: Skill curation shows consequences before approval

Skills SHALL show suggested packages and manual, assisted and automatic housekeeping controls with eligibility and protection rules. Review exposes affected originals, file-level changes, environment differences, evidence, estimated catalog savings, destination and retirement effects. Learning Journey distinguishes loads from outcomes and offers reversal for eligible changes.

#### Scenario: Review a merge

- **WHEN** a user opens a consolidation suggestion
- **THEN** they can compare every original and proposed file, edit or reject the draft, and see which packages would leave discovery before confirming
