# Deployment

Operational runbooks for running Radium. Behavior contracts live in [`openspec/specs/`](../openspec/specs/); this page only says how to operate the system.

---

## Import an existing Convex deployment

The one-shot importer moves a `convex export` ZIP into the new server's Postgres and blob store before first boot on real data. Imported rows keep their Convex and Better Auth ids exactly, Secret Store rows copy byte-for-byte, and Worker identities, enrollment receipts and project folders import so existing Workers recover by key proof. Legacy plaintext (chat titles, queued prompts, messages, workspace/project names) is custody-sealed during the import and released to native sealed fields when you unlock and keys appear — it is never stored plaintext. The import refuses — writing nothing — unless the Convex-side preconditions below are complete.

### Before you import

- **Finish the ownership backfill on Convex first:** `migrations.ts runAll` plus every `verify*` check must be complete, and the E2EE migration must not be frozen mid-run. The E2EE cutover itself does not need to have run — plaintext and custody rows are sealed/carried by the importer — but workspace attribution from the backfill does. See the verification steps in [`deprecated/Radium_Gateway/Ownership.md`](./deprecated/Radium_Gateway/Ownership.md) and the [E2EE Phase 9 rollout](./deprecated/deployment.md#e2ee-phase-9-rollout-approval-required) in the preserved deployment runbook.
- **Keep `BETTER_AUTH_SECRET` and `OPAQUE_SERVER_SETUP` unchanged** from the Convex deployment: unexpired Better Auth sessions import only under the same auth secret, and OPAQUE password sign-in only works under the original server setup, which is never rotated.
- **Put every Convex KEK version in `SECRET_STORE_KEYS`** on the new server before importing. The importer refuses when the export contains a key version your keyring lacks.
- **Import into a fresh, empty database.** The importer refuses a non-empty target unless `--allow-nonempty` is passed; primary-key collisions refuse either way.

### Run the import

Export from the Convex deployment directory, then do a dry run first:

```sh
$ bunx convex export --include-file-storage --path /tmp/radium-export.zip
$ bun run --cwd packages/server import:convex /tmp/radium-export.zip --dry-run
```

Read the dry-run report (per-table exported → imported counts, tables not carried, unknown tables, and counted repairs/drops) before the real run:

```sh
$ bun run --cwd packages/server import:convex /tmp/radium-export.zip
```

Expected output ends like:

```text
Import complete.

Tables (exported -> imported):
  aisdk_chats: 12 -> 12
  workspaces: 2 -> 2
  ...

Blobs: wrote 3 of 5 stored file(s) in the export.
```

After the import, verify before trusting the data: sign in, unlock your keys, open an old chat and confirm its content decrypts, and check the report's repairs section for anything you did not expect (dropped folders, unlinked keys, skipped tables). Existing Workers recover their identity with their original setup code or key proof; ACP chats open without their old Worker bindings until a fresh session starts. Chats and names that were plaintext or custody-sealed in the export stay encrypted under custody until your unlock creates keys — creating a chat's first key epoch (or a workspace epoch, for names) releases them to native sealed fields automatically.

### If the import fails

- **Refusals write nothing.** Planning maps the whole export before any write, so a refusal (incomplete backfill or cutover, custody rows, unsealed names, missing KEK version, missing stored files) leaves the target untouched — fix the export or the environment and re-run the same command.
- **A failed run can be re-run as-is.** Blobs written before the row transaction are removed again when it fails, and rows insert in one transaction, so re-running against the same target is safe.
- **Post-commit verification failure is the exception:** if the importer reports that verification failed after rows were committed, wipe the target database and re-run the import from scratch. `--allow-nonempty` is for tests and deliberate recovery, not for resuming a partial import.
