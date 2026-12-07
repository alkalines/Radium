# Spec Delta

## Purpose

Instance administration for Radium operators: who may administer the deployment as a whole, what aggregate operational surfaces they may read, and the hard privacy boundary that admin tooling never crosses into chat content, credentials, telemetry, or sealed data.

## ADDED Requirements

### Requirement: Instance admin is orthogonal to workspace roles

Instance admin SHALL be a per-user grant independent of workspace owner or member status. Holding the grant SHALL NOT confer workspace access, and workspace ownership SHALL NOT confer the grant; workspace and chat visibility predicates SHALL decide workspace-level access exactly as before, grant or no grant.

#### Scenario: Admin who is not a member gets nothing

- **WHEN** an instance admin who is not a member of a workspace opens that workspace
- **THEN** the request is refused as it would be for any non-member and no workspace data is returned

#### Scenario: Grant changes no workspace access

- **WHEN** a user's instance-admin grant is revoked
- **THEN** their workspace owner/member access is unchanged

### Requirement: Admin access is checked on every call and revocation is immediate

Every admin procedure SHALL verify the caller's grant at call time. A signed-in caller without the grant SHALL receive `FORBIDDEN` and no data; a caller without a valid session SHALL receive `UNAUTHORIZED`. Once a grant is revoked, the next admin call SHALL be refused while the caller's ordinary session remains valid for non-admin procedures.

#### Scenario: Non-admin refused with no data

- **WHEN** a signed-in user without the grant calls any admin procedure
- **THEN** the call fails with `FORBIDDEN` and returns no user, workspace, job, storage, or audit data

#### Scenario: Revocation takes effect on the next call

- **WHEN** an admin revokes another user's grant and that user calls an admin procedure
- **THEN** the call fails with `FORBIDDEN`, and the same user can still call their own workspace procedures

### Requirement: The first admin is granted outside the API

An instance with no instance admins SHALL NOT gain one through any client-facing procedure: every grant procedure requires an existing admin caller. The first grant is created by the deployment operator through a server-side operator tool, and later grants go through the audited admin procedures.

#### Scenario: No API path creates the first admin

- **WHEN** any signed-in user calls the grant procedure on an instance with no admins
- **THEN** the call fails and no grant exists afterwards

### Requirement: The last admin cannot be revoked through the API

Admin procedures SHALL refuse to revoke the sole remaining instance admin, including when the caller revokes themselves. Revoking one of two or more admins SHALL succeed, and the revoked caller's next admin call is refused.

#### Scenario: Last-admin revoke refused

- **WHEN** the only instance admin calls the revoke procedure on themselves
- **THEN** the revoke is refused and they remain an instance admin

#### Scenario: Self-revoke with a successor succeeds

- **WHEN** one of two instance admins revokes their own grant
- **THEN** the revoke succeeds and their next admin call is refused

### Requirement: Admin surfaces expose no content, credentials, or sealed data

Admin reads SHALL return only account metadata, workspace metadata, and aggregate counts or byte totals. They SHALL NOT return chat content or sealed boxes, sealed workspace/project/member names, Secret Store values or previews, E2EE key material, telemetry requests or exports, account credential rows, session tokens, session IP/user-agent data, workspace settings contents, file bytes or E2EE coordinates, or jobs payloads or error text.

#### Scenario: Workspace read carries no name or settings

- **WHEN** an instance admin lists workspaces
- **THEN** each entry carries ids, owner, timestamps, and aggregate counts, with no name field and no settings values

#### Scenario: Jobs overview carries no payloads

- **WHEN** an instance admin reads the jobs overview
- **THEN** it shows counts by type and state with no payload fields and no error text

#### Scenario: Users read carries account metadata only

- **WHEN** an instance admin lists users
- **THEN** entries carry id, email, name, creation time, and workspace/session counts, with no credential or session-token fields

### Requirement: Admins never act as another user

No admin procedure SHALL impersonate a user, set another user's password, create a user, or delete a user. Admin actions SHALL execute and be recorded under the admin caller's own identity; the strongest account action is revoking a target user's sessions, after which the target must sign in again themselves.

#### Scenario: Session revocation signs the target out

- **WHEN** an instance admin revokes all sessions of a target user
- **THEN** the target's next authenticated call is refused, live calls stop, and the target can sign in again with their own credentials

#### Scenario: Revocation is attributed to the admin, not the target

- **WHEN** an instance admin revokes a target user's sessions
- **THEN** the audit record names the admin as the actor and the target as the subject

### Requirement: Storage and health reads are aggregates

Storage reads SHALL report instance totals and per-workspace or per-uploader file counts and byte totals derived from stored metadata, without reading file bytes or naming individual files. The admin health surface SHALL combine the public reachability probe with instance aggregate counts and SHALL NOT add error details beyond what the public probe reports.

#### Scenario: Per-workspace storage totals

- **WHEN** an instance admin reads storage usage
- **THEN** each workspace shows a file count and byte total and no per-file rows are returned

### Requirement: Every admin mutation is audit-recorded atomically

Each admin mutation (grant, revoke, session revocation) SHALL write an audit record naming the actor, action, and target in the same transaction as the mutation; if the audit record cannot be written, the mutation SHALL NOT be applied. Audit records SHALL be append-only through the API — no procedure edits or deletes them — and readable only through admin procedures. Reads SHALL NOT create audit records.

#### Scenario: Failed audit rolls the mutation back

- **WHEN** an admin mutation's audit write fails
- **THEN** neither the mutation nor any partial effect is visible afterwards

#### Scenario: Audit log is admin-only and append-only

- **WHEN** a non-admin calls the audit read, or any caller attempts to modify an audit record through the API
- **THEN** the call is refused and the record is unchanged
