## 1. Preconditions (T11.1)

- [x] 1.1 Read the export ZIP manifest and refuse unless `migrations.ts runAll` + all `verify*` checks are done and the E2EE migration is not frozen; print the Convex runbook pointer on refusal (custody/plaintext rows are sealed at import per 2.6, not refused)
- [x] 1.2 Add tests for each refusal case (backfill incomplete, migration frozen) and for custody carry/seal planning

## 2. Rows (T11.2)

- [x] 2.1 Copy tables with `_id` verbatim into Postgres (text PKs, UUIDv7 only for genuinely new rows)
- [x] 2.2 Copy Better Auth user/session/OPAQUE registration records verbatim; `OPAQUE_SERVER_SETUP` is never rotated
- [x] 2.3 Map `workspaces`/`projects` `legacyContent` of kind `workspace_member` to `name_box`/`name_key_id`/`name_epoch`; drop plaintext `name`/`icon` from native columns, custody-sealing non-default plaintext names per 2.6 instead of refusing
- [x] 2.4 Map `projects.userId` of a missing user to null and `projects.folders` into `project_folders`
- [x] 2.5 Import Worker identities, keys, enrollment receipts, presence temp directories, Gateway columns, Worker API keys, E2EE worker keys/pairings and per-chat Worker selections verbatim so Workers recover by key proof

- [x] 2.6 Custody-seal legacy plaintext at import (chat title/queue/history, row messages, workspace/project names) and carry existing custody boxes into `e2ee_legacy_custody` sidecars; create the custody seed when the export has none
- [x] 2.7 Release custody server-side when native keys appear: chats on chat-key creation (native title/queue/messages), names on workspace-epoch creation (name boxes); failed release keeps the sidecar and never blocks key creation

- [x] 2.8 Client-side conversion for legacy boxes sealed to chat/identity/owner keys (kind != custody): open with the unlocked client on chat open, reseal natively, delete sidecars (2 chats / 2 messages in the reference local export; contents preserved in sidecars meanwhile)

## 3. Secrets and files (T11.3–T11.4)

- [x] 3.1 Copy Secret Store rows verbatim with identical namespaces and key versions; report legacy namespaces dropped by the new schema (`provider:`, `balance:…:tools`, `mcp:`) copied verbatim and unreachable, never renamed
- [x] 3.2 Copy `_storage` objects into blobs (fs driver in tests; S3 driver behind the same port)

## 4. Verification (T11.5)

- [x] 4.1 Per-table row counts export-vs-import and cross-table edge checks (FK orphans, wrap coverage, epoch currency)
- [x] 4.2 Import a real non-production export in a disposable compose stack; sign in and decrypt an old chat end to end
- [x] 4.3 Record the runbook: preconditions, command, expected output, failure recovery (re-run safety decision documented in design)
