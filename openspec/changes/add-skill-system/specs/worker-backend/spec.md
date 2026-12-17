# Worker Backend spec delta

## ADDED Requirements

### Requirement: Skill discovery and reads are sealed, granted, and confined

The Worker SHALL support sealed read-class skill discovery and single-resource reads under the standing owner Read grant like `read`. Discovery SHALL be confined to the selected directory's and the user home's skill roots and AGENTS.md locations, return only bounded catalog metadata plus capped AGENTS.md contents, and reject paths resolving outside those roots.

#### Scenario: Granted discovery returns a bounded catalog

- **WHEN** the server requests discovery under a valid standing grant
- **THEN** the Worker returns catalog metadata for valid skills and no file contents beyond the capped AGENTS.md texts

#### Scenario: Discovery never enumerates the home directory

- **WHEN** a discovery request names a path outside the skill and AGENTS.md roots
- **THEN** the Worker refuses it before reading anything

### Requirement: Nested instructions stay within the authorized read

The Worker SHALL return bounded nested guidance through the sealed read under the same owner grant, selected directory and execution target as the file. It SHALL skip missing, empty, unreadable or escaping instruction files without failing the requested read. A refused or failed read SHALL yield no guidance.

#### Scenario: Sandbox read encounters an escaping link

- **WHEN** a sandbox file read succeeds but the adjacent `AGENTS.md` resolves outside the selected directory
- **THEN** the read succeeds without the linked instructions and the Worker never consults the host as a fallback

#### Scenario: Read grant is revoked

- **WHEN** a file read is refused because its grant is no longer valid
- **THEN** the Worker reads neither the requested file nor any nested instructions

### Requirement: Skill install and trash are approval-gated sealed mutations

Installing, trashing, or restoring a skill SHALL be a sealed Worker task requiring per-call owner-signed approval over the exact input. Install SHALL run the skills.sh CLI on the Worker with server-constructed arguments, bounded timeout and output, writing only under the target scope root. Trash/restore SHALL move directories only within the scope skills/trash roots.

#### Scenario: Approved install lands in scope

- **WHEN** an owner-approved install targets user scope
- **THEN** the skill exists under `~/.agents/skills/<name>/` on that Worker and the receipt reports it

#### Scenario: Unapproved install refuses

- **WHEN** an install request lacks a valid owner approval signature
- **THEN** the Worker executes nothing and reports the refusal

#### Scenario: Claimed tasks are not rerun

- **WHEN** an install task is claimed and its receipt is lost
- **THEN** the Worker does not re-execute it automatically
