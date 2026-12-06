# Deployment

Operational runbook for running Radium: the Compose quickstart, local development, environment, and the one-off import of an existing Convex deployment. Behavior contracts live in [`openspec/specs/`](../openspec/specs/); this page only says how to operate the system.

---

## Quickstart (Docker Compose)

The production stack is five services on one origin: Caddy in front, the web app (`apps/web`) and the server (`packages/server`) behind it, plus Postgres (system of record) and Valkey (ephemeral/live state). [`docker-compose.yml`](../docker-compose.yml) only pulls published images from GHCR (`ghcr.io/alkalines/radium-server`, `ghcr.io/alkalines/radium-web`; pin a version with `RADIUM_VERSION`) — it never builds. The Worker is not part of the stack — it runs on each machine whose files and commands Radium may use; see [`packages/worker/README.md`](../packages/worker/README.md).

Generate the required secrets once and keep them: losing `SECRET_STORE_KEYS` loses every stored credential, and `OPAQUE_SERVER_SETUP` never rotates.

```sh
$ export SECRET_STORE_KEYS="1:$(openssl rand -base64 32)"
$ export BETTER_AUTH_SECRET="$(openssl rand -base64 32)"
$ export OPAQUE_SERVER_SETUP="$(bunx better-auth-opaque create-setup)"
$ export AUTH_PROXY_SECRET="$(openssl rand -hex 32)"
$ export POSTGRES_PASSWORD="$(openssl rand -base64 32)"
$ docker compose up -d
```

Open <http://localhost:3000> (or `$PORT`), create an account, then configure a provider and its credential under **Gateway** and issue an API key. The server applies the checked-in Drizzle migrations on boot (`packages/server/docker-entrypoint.sh`); state lives in the `postgres-data` and `server-data` volumes, while Valkey holds only rebuildable ephemeral state.

Set `SITE_URL` when the deployment has a public origin other than `http://localhost:<port>` (for example behind HTTPS in Caddy with a real hostname), and set `RADIUM_ADDRESS` in the Caddy service environment to that hostname for automatic certificates. The full variable list with defaults is the `environment:` block in [`docker-compose.yml`](../docker-compose.yml) and [`packages/server/.env.example`](../packages/server/.env.example) — copy values from there, not from this page.

**Back up:** the Postgres volume and the `server-data` volume (blob files when `BLOBS_DRIVER=fs`). Nothing in Valkey needs backup.

### All-in-one image

For a single-container deployment, the same stack runs from one image — Postgres, Valkey, server, web and Caddy under supervisord, with all state (database, Valkey AOF, blobs) in one `/data` volume:

```sh
$ docker compose --profile all-in-one up -d all-in-one
```

Set the same secrets as the Compose quickstart (the `all-in-one` service in [`docker-compose.yml`](../docker-compose.yml) forwards them); `POSTGRES_PASSWORD` is applied when the data directory is first initialized. The image is `ghcr.io/alkalines/radium-all-in-one`, built from [`docker/Dockerfile.all-in-one`](../docker/Dockerfile.all-in-one). Prefer the multi-service stack when you want independent scaling or separate backups per component.

### Images without Compose

Build either image from the repository root and run it with the environment from `packages/server/.env.example`:

```sh
$ docker build -f packages/server/Dockerfile .
$ docker build -f apps/web/Dockerfile .
```

The release workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) publishes `radium-server`, `radium-web`, and `radium-all-in-one` images on release tags. Until the first release publishes them, build locally with the commands above (or build the all-in-one with `docker build -f docker/Dockerfile.all-in-one .`) and tag/push to GHCR yourself.

---

## Local development

```sh
$ bun install
$ docker compose -f docker-compose-dev.yml up -d     # Postgres + Valkey on loopback
$ cp packages/server/.env.example packages/server/.env   # then fill in the secrets
$ bun run dev                                  # server (3001), Vite (3000), Worker watcher
```

`bun run dev:services` is the same Compose command with `--wait`. Add `--profile s3` to `docker-compose-dev.yml` for the S3 blob test store, or `--profile proxy` to put Caddy in front of the host processes on port 8080. To run the web app and server in Docker instead of as host processes (against the same dev database), add `--profile app` and `--build`: `docker compose -f docker-compose-dev.yml --profile app up --build` serves <http://localhost:3000> (export a real `OPAQUE_SERVER_SETUP` first; the other app-profile secrets default to throwaway dev values). Enroll the Worker first (`bun run --cwd packages/worker setup`); without enrollment its startup fails while the other processes continue.

Web-only work is `bun run --cwd apps/web vite:dev`. The web app forwards `/api/*` (including Better Auth at `/api/auth/*`) to the server at `SERVER_URL` (default `http://localhost:3001`) and relays `/api/ws` through its Nitro route; in Compose, Caddy routes `/api/*` directly and the forward is only a fallback.

**Schema changes:** edit the owning package's Drizzle schema fragment, then `bun run --cwd packages/server db:generate`. Never hand-edit the generated `packages/platform/src/db/schema/auth.ts`; regenerate it with `bun run --cwd packages/server auth:schema` after any Better Auth change.

---

## Import an existing Convex deployment

This is the one place Convex still appears, and it is one-off operator tooling, not a running service: the importer parses a `convex export` ZIP offline and writes Postgres and the blob store. Nothing Convex runs in `bun run dev`, the Docker images, or Compose. If you are starting fresh, skip this section.

The importer moves a `convex export` ZIP into the new server's Postgres and blob store before first boot on real data. Imported rows keep their Convex and Better Auth ids exactly, Secret Store rows copy byte-for-byte, and Worker identities, enrollment receipts and project folders import so existing Workers recover by key proof. (A Worker enrolled through the old Convex backend must still re-enroll with a new setup code — see [`packages/worker/README.md`](../packages/worker/README.md).) Legacy plaintext (chat titles, queued prompts, messages, workspace/project names) is custody-sealed during the import and released to native sealed fields when you unlock and keys appear — it is never stored plaintext. The import refuses — writing nothing — unless the Convex-side preconditions below are complete.

### Before you import

- **Finish the ownership backfill on Convex first:** `migrations.ts runAll` plus every `verify*` check must be complete, and the E2EE migration must not be frozen mid-run. Do this against the existing deployment — the functions are already deployed there; if you must redeploy them, use the pre-cutover code from git history, briefly, for this one-off step only. The E2EE cutover itself does not need to have run — plaintext and custody rows are sealed/carried by the importer — but workspace attribution from the backfill does. See the verification steps in [`deprecated/Radium_Gateway/Ownership.md`](./deprecated/Radium_Gateway/Ownership.md) and the [E2EE Phase 9 rollout](./deprecated/deployment.md#e2ee-phase-9-rollout-approval-required) in the preserved deployment runbook.
- **Keep `BETTER_AUTH_SECRET` and `OPAQUE_SERVER_SETUP` unchanged** from the Convex deployment: unexpired Better Auth sessions import only under the same auth secret, and OPAQUE password sign-in only works under the original server setup, which is never rotated.
- **Put every Convex KEK version in `SECRET_STORE_KEYS`** on the new server before importing. The importer refuses when the export contains a key version your keyring lacks.
- **Import into a fresh, empty database.** The importer refuses a non-empty target unless `--allow-nonempty` is passed; primary-key collisions refuse either way. In Compose, import before starting the `server` service (or with it stopped), against the published loopback Postgres port, from a host checkout of this repository — the importer is host tooling, not part of the server image:

```sh
$ DATABASE_URL="postgres://radium:<password>@localhost:5432/radium" \
  bun run --cwd packages/server import:convex /tmp/radium-export.zip --dry-run
```

### Run the import

Export from the Convex deployment, then do a dry run first:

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
