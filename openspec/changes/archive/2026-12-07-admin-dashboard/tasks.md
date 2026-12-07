## 1. Design

- [x] 1.1 Write the actor/grant model design (who is an instance admin, how membership is stored, how revocation propagates)
- [x] 1.2 Write the privacy threat model: explicit list of things admin surfaces must never expose, mapped to existing specs (workspaces, chatroom, telemetry)
- [x] 1.3 Inventory surfaces (users, workspaces, jobs, storage, health) with read/action columns and audit requirements per action
- [x] 1.4 Draft capability spec delta(s) under specs/ for review; implementation scope recorded in design.md, executed as §3–§5 below in this change

## 2. Verification of the design

- [x] 2.1 Review against specs/platform, specs/workspaces, specs/telemetry privacy requirements; adjust until no surface contradicts them
- [x] 2.2 Record open questions and rejected options in design.md

## 3. Backend and tRPC implementation

- [x] 3.1 Add `instance_admins` and `admin_audit_events` schema fragments (platform db/schema, re-exported by the server schema index); generate the additive migration with `db:generate` and review the snapshot diff
- [x] 3.2 Add the `adminProcedure` factory (per-call grant check on `sessionProcedure`) and an own-status session read for UI gating in `packages/server/src/admin/`
- [x] 3.3 Add operator CLI scripts `admin:grant` / `admin:revoke` / `admin:list` (bootstrap + break-glass; audited with null actor; last-admin refusal without `--revoke-last-admin`)
- [x] 3.4 Implement `admin.*` procedures: `admins.list/grant/revoke`, `users.list` + `users.revokeSessions`, `workspaces.list` (metadata + aggregates), `jobs.overview`, `storage.overview`, `health`, `audit.list`, each mutation writing its audit row in the same transaction
- [x] 3.5 Add the `packages/server/src/admin/` folder README map and mount `adminRouter` in the root tRPC router
- [x] 3.6 Add authorization-matrix tests against real Postgres/Valkey (non-admin refused everywhere, revoked admin refused next call with workspace access unchanged, non-member admin still gets workspace `NOT_FOUND`, last-admin refusal, audit-failure rollback, CLI bootstrap on an empty table, session revocation ends live calls)
- [x] 3.7 Document the bootstrap grant in the `docs/deployment.md` runbook

## 4. Web interface implementation

- [x] 4.1 Place the admin section per the interface-design spec (Settings), shown only when the own-status read is true; server refusal remains authoritative
- [x] 4.2 Build the screens backed by the §3 procedures: overview (health + counts), users (list, revoke sessions, grant/revoke admin), workspaces (aggregate list), jobs (type/state counts), storage (per-workspace bytes), audit log (read-only); no placeholder data
- [x] 4.3 Do not mount the vendored Better Auth UI admin components (`apps/web/src/components/auth/admin/`); audit any client registration of that plugin and remove or neutralize it
- [x] 4.4 Verify the web app per repo policy (`vite:build`, web tests; browser verification reported separately)

## 5. Verification of the implementation

- [x] 5.1 Run `openspec validate --all --strict` and server typecheck; run lint/format checks on all touched packages/paths
- [x] 5.2 Run the focused admin tests plus affected existing suites against real Postgres/Valkey where services are available; report any Docker-dependent verification as blocked on the user-run command instead of claiming it ran

## 6. Admin screen revision (replaces the Settings placement in §4)

- [x] 6.1 Add an Admin Dashboard entry to the UserButton menu, rendered only when the own-status read is true, and remove the Instance item from Settings → Account (including its sidebar query)
- [x] 6.2 Add the dedicated Admin screen: `staticData.screen: "admin"` owned by the Window, with a Settings-style layout (240px sidebar, `Back to app`, search, one Admin section) and no workspace switcher
- [x] 6.3 Split the admin panel into individual pages — Overview, Users, Workspaces, Permissions (grant list + grant/revoke controls), Jobs, Storage, Audit Logs — at `/admin/*` routes backed by the existing §3 procedures; remove the `/settings/admin` route
- [x] 6.4 A signed-in non-admin opening an `/admin/*` URL directly sees no admin sidebar pages and no admin data, only the restricted-access notice
- [x] 6.5 Verify: `openspec validate --all --strict`, web build + web tests, lint/format on touched paths; browser verification reported separately
