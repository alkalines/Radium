# Design the instance admin dashboard

## Why

T14 of the former plan was deliberately last and undesigned: instance-level
administration (users, workspaces, jobs, storage, health) is a separate
scope from workspace ownership and must be designed before any UI or
procedures exist. This change produces that design; implementation follows
as separate changes once approved.

## What Changes

- Define the instance-admin actor (distinct from workspace owner/member) and how it is granted/revoked
- Threat-model the boundary: admin tooling MUST NOT bypass personal-chat privacy or read sealed content
- Inventory candidate surfaces: users, workspaces, jobs/outbox health, storage usage, server health/version
- Decide read-only vs action-taking scope per surface, with audit logging for every action
- Produce the capability spec(s) and a task breakdown for implementation changes (recorded here, executed later)

## Out of Scope

No implementation in this change; no changes to workspace authorization; no instance-admin access to chat content, credentials, or telemetry content.
