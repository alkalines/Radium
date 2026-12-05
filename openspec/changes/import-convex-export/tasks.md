## 1. Preconditions (T11.1)

- [ ] 1.1 Read the export ZIP manifest and refuse unless `migrations.ts runAll` + all `verify*` checks and `e2ee_migration_state.cutoverComplete` are done and no rows need `legacyContent` custody; print the Convex runbook pointer on refusal
- [ ] 1.2 Add tests for each refusal case (backfill incomplete, cutover incomplete, custody rows present)

## 2. Rows (T11.2)

- [ ] 2.1 Copy tables with `_id` verbatim into Postgres (text PKs, UUIDv7 only for genuinely new rows)
- [ ] 2.2 Copy Better Auth user/session/OPAQUE registration records verbatim; `OPAQUE_SERVER_SETUP` is never rotated
- [ ] 2.3 Map `workspaces`/`projects` `legacyContent` of kind `workspace_member` to `name_box`/`name_key_id`/`name_epoch`; drop plaintext `name`/`icon` and refuse rows with a non-default plaintext name and no sealed box
- [ ] 2.4 Map `projects.userId` of a missing user to null and `projects.folders` into `project_folders`

## 3. Secrets and files (T11.3–T11.4)

- [ ] 3.1 Copy Secret Store rows verbatim with identical namespaces and key versions; refuse/skip legacy namespaces dropped by the new schema (`provider:`, `balance:…:tools`, `mcp:`) with a report
- [ ] 3.2 Copy `_storage` objects into blobs (fs driver in tests; S3 driver behind the same port)

## 4. Verification (T11.5)

- [ ] 4.1 Per-table row counts export-vs-import and cross-table edge checks (FK orphans, wrap coverage, epoch currency)
- [ ] 4.2 Import a real non-production export in a disposable compose stack; sign in and decrypt an old chat end to end
- [ ] 4.3 Record the runbook: preconditions, command, expected output, failure recovery (re-run safety decision documented in design)
