# Workspaces

## Purpose

Workspace ownership boundary, membership, settings, projects, per-user
preferences, and sealed names. Owners manage configuration, credentials, API
keys, MCP servers, defaults, and telemetry; explicit members use configured
models and shared chats. Better Auth organizations do not grant workspace
access; membership is a direct `workspace_members` row.

## Requirements

### Requirement: Personal workspace is provisioned inside sign-up

Every user SHALL have a personal workspace created within the Better Auth
sign-up transaction itself (no separate provisioning step, no account left
without a workspace on hook failure).

#### Scenario: Fresh sign-up lands on Home

- **WHEN** a new user completes OPAQUE sign-up and opens Home
- **THEN** their personal workspace exists with them as owner

### Requirement: Workspace access is one joined read with Convex-compatible errors

`workspaceProcedure`/`ownedWorkspaceProcedure` SHALL load workspace + settings
in one statement per request. Missing, archived, or foreign workspaces answer
`NOT_FOUND`; members calling owner-only procedures answer `FORBIDDEN`.

#### Scenario: Stranger and member matrix

- **WHEN** a non-member reads a workspace and a member calls an owner-only procedure
- **THEN** the non-member gets `NOT_FOUND` and the member gets `FORBIDDEN`

### Requirement: Caps are enforced under row locks

Owned-workspace (100), member (200), project (200), and pinned/hidden-model
(200) caps SHALL be enforced by locking the owner or workspace row, answering
`PRECONDITION_FAILED` at the cap. "Keep one active workspace" serializes on
the owner's user row.

#### Scenario: Cap reached

- **WHEN** an owner at the owned-workspace cap creates another workspace
- **THEN** the request fails with `PRECONDITION_FAILED` and no row is written

### Requirement: Names are sealed, colors are plaintext

Workspaces and projects SHALL store names/icons only as sealed boxes bound
to the member key + epoch (compare-and-set write, key epoch must be current,
16 KiB cap). There is no plaintext name column. Default (all-null box) means
"Workspace"/"Project".

#### Scenario: Rename with a stale box

- **WHEN** a client renames using a box from a superseded key epoch
- **THEN** the write is refused

### Requirement: Member removal revokes chat access and forces rekey

Removing a member SHALL drop their chat memberships, flag affected shared
chats for rekey, and — for keyed workspaces — rotate keys; until rotation
support lands for a workspace, removal from a keyed workspace is refused
rather than silently leaving keys valid.

#### Scenario: Removed member loses shared chats

- **WHEN** an owner removes a member of a keyed workspace with rotation
- **THEN** the member can no longer read the shared chats and affected chats are flagged for rekey

### Requirement: Settings reads are audience-scoped

Members SHALL receive only the Chatroom defaults they need from
`workspaces.settings`; routing, limits, and telemetry settings are read only
by their owner procedures. Writes go through one upsert on
`ownedWorkspaceProcedure`.

#### Scenario: Member cannot read routing settings

- **WHEN** a member calls the owner routing-settings read
- **THEN** the request is refused and no preference values are returned

### Requirement: Archived workspaces refuse work and hide from members

Archiving SHALL refuse workspaces that still have chats. Archived
workspaces answer `NOT_FOUND` to members; owners can list under Archived and
restore.

#### Scenario: Archive with chats, then restore

- **WHEN** an owner archives a workspace containing chats, then archives an empty one and restores it
- **THEN** the first archive is refused, the second succeeds, and the restored workspace is usable again
