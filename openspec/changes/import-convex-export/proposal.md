# Import a Convex export into Postgres

## Why

Existing deployments must move to the new backend before 1.0. This is T11 of
the former backend-rewrite plan, now tracked as an OpenSpec change. The import is
one-shot, from a `convex export` ZIP, with IDs and Secret Store rows copied
verbatim (see specs/platform and specs/e2ee for the invariants).

## What Changes

- Refuse to import unless Convex-side preconditions are complete (ownership backfill + E2EE cutover), pointing at the Convex runbook otherwise
- Copy all in-scope table rows with IDs verbatim, including Better Auth and OPAQUE records
- Map `legacyContent` workspace-member names to sealed `name_box` material; handle project folder/user edge cases
- Copy Secret Store rows verbatim (same namespaces/key versions); refuse or skip legacy namespaces
- Copy `_storage` files into the blobs port
- Verify with per-table counts and cross-table edge checks; prove a real non-production export imports and old chats decrypt

## Out of Scope

No dual-write or rollback-to-Convex path; no Worker rows (Workers re-enroll); legacy pre-workspace/pre-E2EE data must be migrated on Convex first, not here.
