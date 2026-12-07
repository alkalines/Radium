# Implement the instance admin dashboard

## Why

T14 of the former plan was deliberately last and undesigned: instance-level administration (users, workspaces, jobs, storage, health) is a separate scope from workspace ownership and must be designed before any UI or procedures exist. This change first records that design and then implements it end to end — schema and backend procedures, the tRPC surface, an operator bootstrap CLI, and the web interface — so the dashboard ships as one reviewed change against the `instance-admin` capability spec.

## What Changes

- Define the instance-admin actor (distinct from workspace owner/member) and how it is granted/revoked, bootstrapped by an operator CLI and checked per request
- Threat-model the boundary: admin tooling MUST NOT bypass personal-chat privacy or read sealed content
- Inventory candidate surfaces: users, workspaces, jobs/outbox health, storage usage, server health/version
- Decide read-only vs action-taking scope per surface, with audit logging for every action
- Add the `instance_admins` and `admin_audit_events` tables (additive migration) and the `adminProcedure` tRPC surface: admins, users, workspaces, jobs, storage, health, and audit reads/actions
- Add the web admin interface as a dedicated Admin screen with a Settings-style sidebar (Overview, Users, Workspaces, Permissions, Jobs, Storage, Audit Logs), opened from an Admin Dashboard entry in the User menu shown only to instance admins and replacing the Settings Instance item; gated by an own-status read and enforced server-side
- Cover the authorization matrix and privacy boundary with tests against real Postgres/Valkey

## Capabilities

- New capability `instance-admin`: the instance-admin actor and grant model, the never-expose privacy boundary for admin surfaces, aggregate operational reads (users, workspaces, jobs, storage, health), and mandatory audit recording for every admin mutation. This change implements it across the server (`packages/server`, platform schema fragments), tRPC (`admin.*` procedures), and the web app (`apps/web`).

## Out of Scope

No changes to workspace authorization; no instance-admin access to chat content, credentials, or telemetry content; no Worker fleet, Gateway credential, MCP, or operational-log surfaces.
