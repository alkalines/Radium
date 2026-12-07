# admin

Instance administration (`admin.*`): the grant-checked operator surface over account/workspace metadata and aggregate counts (users, workspaces, jobs, storage, health, audit trail). It is deliberately not a second read path into user content — no chat or sealed data, no credentials, no telemetry, no workspace settings, no impersonation.

## Start here

- **Entry router:** `router.ts` (`adminRouter`, mounted as `admin` in `../trpc/router.ts`) — every aggregate read and the session-revocation action.
- **Grant operations:** `grants.ts` (`grantAdmin`/`revokeAdmin`, shared with the operator CLI in `../../scripts/admin.ts`; the only writers of `instance_admins`).
- **Authorization:** `procedures.ts` (`adminProcedure` — per-call grant-row check on `sessionProcedure`; the own-status `admin.me` read answers `false` for non-admins instead of refusing).
- **Audit:** `audit.ts` (`recordAdminAudit` — append-only rows written in the mutation's transaction; fail-closed, unlike operational logging).

## Allowed upstream imports

- **Allowed (tier-1 host assembly):** `platform/*` (auth schema, domain tables, trpc, system health), `@trpc/server`, `drizzle-orm`, `zod`. No domain-package logic is imported: aggregate reads run over platform-owned tables (`chats`, `files`, `jobs`, workspaces) with counts only.

## Spec

- [Instance-admin spec](../../../../openspec/specs/instance-admin/spec.md) — grant model, privacy boundary, audit guarantees. (The capability spec lands in `openspec/specs/instance-admin/` when the change archives; until then the delta lives under the change.)

## Tests

- **Primary:** `router.test.ts` (authorization matrix over real Postgres/Valkey via `../test/auth.ts`).

## Start here, not there

- Start in `router.ts` for "what can an admin see"; the never-expose list in the spec governs every column selected here — add no content-bearing column without revisiting it.
- Start in `grants.ts` for "who may become an admin"; never write `instance_admins` or `admin_audit_events` outside its transaction helpers.
- Do not add user impersonation, password setting, user/workspace deletion, or jobs payload/error reads here — each was rejected in the change design for privacy reasons.
