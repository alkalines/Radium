# Deployment

Operational runbook for running Radium: the Compose quickstart, local development, environment, and the one-off import of an existing Convex deployment. Behavior contracts live in [`openspec/specs/`](../openspec/specs/); this page only says how to operate the system.

---

## Quickstart (Docker Compose)

Choose the Compose file for what you want to run:

| Mode                  | Command                                                       | Services                                                                            |
| --------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Dev infrastructure    | `bun run dev:services`                                        | Postgres, Valkey, RustFS on loopback                                                |
| Full dev build        | `docker compose -f docker-compose-dev-full.yml up -d --build` | Dev infrastructure, Caddy, and server/web images built from the checkout            |
| Multi-service release | `docker compose up -d`                                        | Caddy, Postgres, Valkey and the published GHCR server/web images                    |
| All-in-one release    | `docker compose -f docker-compose-aio.yml up -d`              | One published GHCR image containing Caddy, Postgres, Valkey, RustFS, server and web |

The two release modes use published images only. Pin Radium's images with `RADIUM_VERSION`. The Worker runs on each machine whose files and commands Radium may use; see [`packages/worker/README.md`](../packages/worker/README.md).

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

Set `SITE_URL` when the deployment has a public origin other than `http://localhost:<port>` (for example behind HTTPS in Caddy with a real hostname), and set `RADIUM_ADDRESS` in the Caddy service environment (on the `all-in-one` service in the all-in-one release) to that hostname for automatic certificates. The full variable list with defaults is the `environment:` block in [`docker-compose.yml`](../docker-compose.yml) and [`packages/server/.env.example`](../packages/server/.env.example) — copy values from there, not from this page.

> **Warning: fresh volumes only.** The checked-in migration chain is written for a fresh database: it deletes pre-E2EE rows from `files`, adds the E2EE file columns as `NOT NULL` with no default, and drops the plaintext `workspaces.name`/`icon` columns. Never boot this chain against a database populated by an intermediate build (for example a long-lived development volume carried across branch builds) — start from an empty Postgres volume, and bring existing Convex data in through the [importer](#import-into-the-release) below, which targets a fresh database.

**Back up:** the Postgres volume and the `server-data` volume (blob files when `BLOBS_DRIVER=fs`). Nothing in Valkey needs backup.

### All-in-one image

The [all-in-one configuration](../docker-compose-aio.yml) uses the same secrets as the multi-service release. It runs Supervisor and keeps state in one `/data` volume (`all-in-one-data`).

```sh
$ docker compose -f docker-compose-aio.yml up -d
```

Only Caddy exposes a host port. The server defaults to filesystem blobs. To use the embedded RustFS on a fresh deployment, set `BLOBS_DRIVER=s3`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`; leave `S3_ENDPOINT` at its default. The image creates the bucket before starting the server or importing. For external S3 in either release, set `S3_ENDPOINT` to your storage and provision the bucket there first. Switching drivers does not move existing attachments.

If you previously used the `all-in-one` profile, stop that container before starting the standalone file. Use the same Compose project name and project directory to reuse its volume.

### Images without Compose

Build either image from the repository root and run it with the environment from `packages/server/.env.example`:

```sh
$ docker build -f packages/server/Dockerfile .
$ docker build -f apps/web/Dockerfile .
```

The release workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) publishes `radium-server`, `radium-web`, and `radium-all-in-one`. The release Compose files need a published tag that includes this packaging.

---

## Edge presets (Cloudflare / Vercel)

The same server package also builds for edge runtimes that cannot hold a long-lived process or TCP connections. Bun/Node remain the reference deployment (and the only one that serves Worker machine sockets); an edge build is for deployments that accept the limits below.

```sh
$ bun run --cwd packages/server build:cloudflare   # cloudflare_module preset; writes .output/server/wrangler.json
$ bun run --cwd packages/server build:vercel       # vercel preset; writes .vercel/output
$ VITE_SUBSCRIPTION_TRANSPORT=sse bun run --cwd apps/web vite:build
```

Deploy the Cloudflare build with Wrangler against the generated config (`.wrangler/deploy/config.json` → `.output/server/wrangler.json`), or the Vercel build as a prebuilt deployment. Give the server the same secrets as a Bun/Node deployment (`packages/server/.env.example` is the full list), plus the edge-only values from that file:

- **Ports adapter:** set `RADIUM_PORTS=edge`. The adapter runs Postgres through postgres-js against a pooled endpoint, Valkey over its HTTP REST API, and blobs over S3 — the interfaces the domains already use, with no per-preset forks in domain code.
- **Database:** on Cloudflare, declare a Hyperdrive binding named `HYPERDRIVE` and the adapter reads its `connectionString` (Hyperdrive pools in transaction mode, which the interactive `db.transaction` calls throughout the server rely on; Neon-class HTTP drivers, which cannot run interactive transactions, are not used). On Vercel, set `DATABASE_URL` to a pooled Postgres endpoint. Apply the checked-in Drizzle migrations to that database before first traffic, exactly as for a self-hosted deployment.
- **Redis:** set `REDIS_REST_URL` and `REDIS_REST_TOKEN` to an Upstash-compatible REST endpoint; `VALKEY_URL` is then not needed. Commands (including the Lua scripts the live log runs) go over REST, and pub/sub over the REST subscribe endpoint's SSE stream. Keep all server processes of one deployment on the same adapter family: the bus tags payloads for single-line SSE transport in every adapter, and a rolling mix of adapter generations is not a supported topology.
- **Blobs:** `BLOBS_DRIVER=s3` is required (edge isolates have no filesystem). Point the S3 settings at R2 (endpoint `https://<account>.r2.cloudflarestorage.com`, region `auto`, bucket provisioned in advance) or any S3-compatible bucket; switching drivers does not move existing attachments.

The limits that come with the presets, stated plainly so none of them surprise anyone:

- **Jobs have no in-process runner.** The lifecycle plugin starts the polling worker only on Bun/Node presets. On edge, Nitro turns the `scheduledTasks` in `packages/server/nitro.config.ts` into Cloudflare Cron Triggers / Vercel Cron, and the `jobs:drain` task drains the same outbox every minute (batches of 10, up to 20 rounds per tick; the next tick continues). Expect job pickup latency of up to about a minute plus handler time, and check the job's `last_error` for failures exactly as on Bun/Node.
- **Subscriptions use SSE.** Build the web app with `VITE_SUBSCRIPTION_TRANSPORT=sse`; the routers are unchanged and resume from `lastEventId` works over SSE as it does over WebSocket, with server pings keeping idle streams alive. SSE needs HTTP/2 end-to-end (Cloudflare and Vercel front doors provide it): behind a self-run HTTP/1.1 proxy, browsers cap concurrent SSE streams per origin and tabs will queue. One stream is also bounded by the platform's per-request duration limit (on Vercel, the function's `maxDuration`); when the platform ends a stream, the client reconnects and resumes from its last event ID rather than losing data, so treat the limit as a reconnect cadence, not a correctness boundary.
- **Worker machine sockets are not served.** Worker enrollment is HTTP, but task dispatch rides a WebSocket per machine, and these presets have no WebSocket server without Durable Objects (rejected for this project). Run Workers against a Bun/Node server deployment; an edge-only deployment has no local file/command execution.
- **OPAQUE on Workers is unmeasured.** The auth caveat in the edge-presets design stands: loading the OPAQUE WASM under a Workers isolate has not been measured in this change, and a preset that cannot load it will fail password sign-in while the rest of the server works. Verify sign-in on a deployed preview before relying on it; the fallback named in the design is classic email/password, and switching an existing account between flows is an auth decision, not a deployment toggle.

Verified for this change: both Nitro builds above, the ports adapter test suite (including the edge adapter against a local REST-redis shim over real Valkey, and a Node-runtime smoke), resumable-stream resume across adapters, and SSE resume locally. Not verified: a deployed preview passing the live-layer resume tests and a Gateway smoke test — that needs hosted Postgres, HTTP Redis, and bucket credentials, and is tracked as the remaining tasks of the `edge-presets` change.

---

## Local development

Set the telemetry opt-outs before installing dependencies so OpenUI skips its installation report. Keep them set for local builds.

```sh
$ export OPENUI_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
$ bun install
$ bun run dev:services                            # Postgres, Valkey, RustFS on loopback
$ cp packages/server/.env.example packages/server/.env   # then fill in the secrets
$ bun run dev                                  # server (3001), Vite (3000), Worker watcher
```

To run the web app and server in Docker, stop the host app processes, export a real `OPAQUE_SERVER_SETUP`, and run `docker compose -f docker-compose-dev-full.yml up -d --build`. Caddy serves <http://localhost:3000> by default. The full build shares the infrastructure-only project's database and uses development-only defaults. If you opt into S3 for the app, create the configured bucket in the dev RustFS first. Enroll the Worker first (`bun run --cwd packages/worker setup`); without enrollment its startup fails while the other processes continue.

Web-only work is `bun run --cwd apps/web vite:dev`. The web app forwards `/api/*` (including Better Auth at `/api/auth/*`) to the server at `SERVER_URL` (default `http://localhost:3001`) and relays `/api/ws` through its Nitro route; in Compose, Caddy routes `/api/*` directly and the forward is only a fallback.

**Schema changes:** edit the owning package's Drizzle schema fragment, then `bun run --cwd packages/server db:generate`. Never hand-edit the generated `packages/platform/src/db/schema/auth.ts`; regenerate it with `bun run --cwd packages/server auth:schema` after any Better Auth change.

---

## Local AI

A Worker can also manage local inference engines on its machine — Docker Model Runner, native vLLM via Docker, Ollama, Hipfire, operator custom images, and built-in presets such as Unlimited-OCR — through the standalone `packages/local-ai` package the Worker runs. Detection only reports what is already present and installs nothing; installation happens only from the explicit **Install** button under **Settings → Local AI**, which pulls what needs no privilege (a user-space Ollama binary under the Worker's state directory, Docker images for vLLM/custom/preset engines) and downloads no model weights. When a step needs sudo (for example Docker itself is missing), the install prompt accepts an optional sudo password that travels sealed with the signed install command, is fed to `sudo -S` on stdin by that Worker for that one command, and is never stored, logged, or reported; leaving it empty installs everything unprivileged and shows the exact remaining owner step, and Docker Model Runner's host-TCP setting and Hipfire's kernel installer are always owner steps with instructions, never automated. The owner configures each pulled model inline on its Settings → Local AI row (context bounded by the model's trained maximum, with a live estimated VRAM footprint at that context), pulls models, and registers a reported local model as an offer of the workspace's one Radium Local AI Gateway provider (explicit zero pricing; each offer keeps its own engine endpoint, and the same model from several engines becomes sibling offers of that one provider); on the host itself, `bun run --cwd packages/local-ai cli presets` lists the code presets and the same CLI (`install`/`preflight`/`pull`/`start`/`stop`) can run one end to end for an agent or operator already on that machine. The full operator detail is [`packages/local-ai/README.md`](../packages/local-ai/README.md) and the Worker integration is in [`packages/worker/README.md`](../packages/worker/README.md).

Engine endpoints bind to loopback on the Worker host by default, because local engine APIs (Docker Model Runner, Ollama, Hipfire) are commonly unauthenticated: anyone who can reach them can use them, so treat a non-loopback bind — an explicit owner opt-in in the tuning profile, shown in reported state — as exposing an unauthenticated inference API to that network, and do not expose these ports beyond a trusted network.

> **A remote server cannot reach a loopback engine.** The endpoint a Worker reports is host-local. If the Radium server runs on a different machine than the Worker, completions to a registered local provider will fail with the Gateway's normal upstream errors until the engine is reachable from the server (same host, LAN bind with the opt-in above, or a tunnel you control). Running inference through the Worker itself is a named follow-up, not implemented here; nothing about the local option changes that.

Hugging Face tokens for gated models are read only from the Worker machine's own environment (`HF_TOKEN`) or local configuration; the server never receives or stores them, and unsigned or stale management commands are refused by the Worker. Automated verification of this change ran against stub HTTP servers and a stub Docker binary only: real Docker Model Runner, vLLM-on-ROCm, Ollama, and Hipfire runs on GPU hardware remain owner-hardware checks, and a green unit suite does not prove they work on your machine.

---

## Machine metrics

Each connected Worker also samples its own machine — CPU utilization (aggregate and per-core), RAM, disk throughput and per-mount space, and per-GPU utilization/VRAM (plus temperature/power where the host exposes them) — and emits a bounded snapshot to the server on a local cadence (default 20 seconds; set `RADIUM_WORKER_METRICS_INTERVAL_MS` on the Worker host to change it, with a 10-second floor the server also enforces as a report rate limit). Disk space is reported per real mounted partition only (block-device partitions and device-mapper volumes, one entry per device): snap/loop images, overlays, FUSE and network mounts are not collected. Monitoring is emit-only: the server never queries, configures, or pauses sampling, there is no remote knob, and a failed or refused report is dropped without affecting tasks, ACP, or presence — the Worker only ever sends this information out. Snapshots are machine aggregates only (no process lists or command lines), a section whose source is missing on the host reads as unavailable rather than zero, and only the workspace owner can read them, in the machine-metrics dialog opened from the Worker's `…` menu under **Settings → Workers**. Figures render as meter bars banded at 80% (elevated) and 90% (critical); when an accepted snapshot shows a resource entering the critical band, the workspace owner gets a notification under the **Worker load** category in Settings → Notifications (on and silent by default, switchable like every category) — staying critical does not re-notify, and the elevated band alone never notifies.

The server keeps the latest snapshot per Worker in Valkey (3-minute TTL, with the newest stored sample as fallback so an offline Worker's last figures still show as last-reported) and a bounded history in Postgres: samples are pruned to the newest 10,000 per Worker and dropped after 7 days, whichever comes first, by the existing `workers:prune` scheduled task. At the default cadence the server stores roughly 4,300 samples per day per Worker until pruning, so watch `worker_metric_samples` growth on a many-Worker deployment; raising `RADIUM_WORKER_METRICS_INTERVAL_MS` is the knob that reduces it. GPU collection probes only tooling already on the host (`nvidia-smi` for NVIDIA, amdgpu sysfs for AMD, plus a cached `rocm-smi --showproductname` lookup matched by PCI device id for AMD marketing names, since sysfs carries only hex ids; nothing is installed): automated verification used recorded tool-output fixtures only, so per-device figures on real GPU hardware remain an owner-hardware check.

---

## Import an existing Convex deployment

This is the one place Convex still appears, and it is one-off operator tooling, not a running service: the importer parses a `convex export` ZIP offline and writes Postgres and the blob store. Nothing Convex runs in `bun run dev`, the Docker images, or Compose. If you are starting fresh, skip this section.

The importer loads a Convex export ZIP into a fresh Postgres database and the destination's blob store. It preserves existing record IDs and Secret Store envelopes and seals legacy plaintext. For the details, see the [platform spec](../openspec/specs/platform/spec.md).

### Automated cutover

Install the pinned legacy CLI in a detached worktree. Keep the source deployment and its code available until you verify the import.

```sh
$ git worktree add --detach ../radium-pre-cutover 8a5271f3f625182d071e4f4c041f7837d2f2ee05
$ (cd ../radium-pre-cutover && bun install --frozen-lockfile)
$ export RADIUM_CONVEX_BACKEND_DIR="$(cd ../radium-pre-cutover/packages/backend && pwd)"
$ export RADIUM_CONVEX_SOURCE_URL=https://your-deployment.convex.cloud
$ bun run --cwd packages/server cutover:convex --check
```

Supply `RADIUM_CONVEX_SOURCE_ADMIN_KEY` through your shell's secret manager before running the check. Use an admin key for that exact deployment. The URL is the Convex backend origin, not the old web app or the `.convex.site` action origin. Check mode makes authenticated read-only calls. With no source configured it reports that and exits. If the check detects an incompatible source, confirm the URL and key and check that the legacy migration functions are deployed. The command never deploys source code.

For apply, quiesce writes to the source, including Workers and any scheduled jobs that modify data being moved. Stop the destination application and configure a fresh database and blob store with the [source secrets](#import-into-the-release). Run one cutover per destination. Use `--apply release` for multi-service Compose, `--apply aio` for all-in-one, or `--apply host` for a host-run server. For example:

```sh
$ bun run --cwd packages/server cutover:convex --apply release
```

The command prints a private backup directory, saves `source-backup.zip` with file storage, runs the applicable backfills, and checks every ownership verification page. Then it downloads `final-export.zip`, dry-runs the importer, and loads the destination. The default backup location is your home directory; set `RADIUM_CUTOVER_DIR` to an existing private directory with enough space for both exports. Keep both ZIPs private: they contain application data and may contain legacy plaintext.

If E2EE cutover already completed on the source, the command verifies ownership without trying to rerun the old plaintext-write migrations. A frozen source, a failed check, or nonempty unmapped tables (including unreconciled legacy telemetry tables) stop the automated cutover. The importer's normal privacy rules still apply: it reports legacy plaintext telemetry payloads that are kept only in the source backup, not loaded into Postgres. Review the report before switching traffic.

Keep the ZIPs and resolve the reported issue before retrying. If only the destination import failed, you can reuse the verified `final-export.zip` with the manual importer and `--reject-unmapped-data`, after checking the [recovery guidance](#if-the-import-fails).

The cutover leaves the destination application stopped. Start it, sign in, and verify old chats and their attachments before moving traffic.

### Prepare an export manually

Finish `migrations:runAll` and every paginated `verify*` check on the existing Convex deployment. The [ownership verification runbook](./deprecated/Radium_Gateway/Ownership.md#verification) lists the checks. Ensure the [E2EE migration](./deprecated/deployment.md#e2ee-phase-9-rollout-approval-required) is not frozen mid-run; completing a full E2EE cutover is unnecessary for this import.

Run the CLI from `packages/backend` in the detached worktree above. Configure it for your existing source deployment and confirm the selected project and deployment before running any backfill. Quiesce writes to the old application before taking the final export. For the selected Convex project's production deployment, export to a private directory outside either worktree:

```sh
$ bunx convex export --prod --include-file-storage --path "$HOME/radium-export.zip"
```

If the source is a different deployment, use the [CLI deployment selector](https://docs.convex.dev/cli/reference/export) for that source instead of `--prod`. Keep the ZIP private; it contains application data and may contain legacy plaintext.

### Import into the release

Set the destination's `BETTER_AUTH_SECRET` and `OPAQUE_SERVER_SETUP` to the values from Convex. Include every source key version in `SECRET_STORE_KEYS`. Use a fresh database and blob store, and configure the final blob driver before importing. Run from the **new checkout** with the release environment loaded. Read the dry-run report before the real import, including skipped or unknown tables and any repairs. The dry run examines the export without touching the target; the import command initializes the schema and checks the target before loading data.

For the multi-service release:

```sh
$ docker compose stop server web caddy
$ docker compose up -d --wait postgres valkey
$ docker compose run --rm -v "$HOME/radium-export.zip:/import.zip:ro" server import:convex /import.zip --dry-run
$ docker compose run --rm -v "$HOME/radium-export.zip:/import.zip:ro" server import:convex /import.zip
$ docker compose up -d
```

For the all-in-one release, the import container uses the same `/data` volume and starts only the storage processes. Keep the normal container stopped until the import exits:

```sh
$ docker compose -f docker-compose-aio.yml stop all-in-one
$ docker compose -f docker-compose-aio.yml run --rm -v "$HOME/radium-export.zip:/import.zip:ro" all-in-one import:convex /import.zip --dry-run
$ docker compose -f docker-compose-aio.yml run --rm -v "$HOME/radium-export.zip:/import.zip:ro" all-in-one import:convex /import.zip
$ docker compose -f docker-compose-aio.yml up -d
```

For a host-run destination, run `bun run --cwd packages/server db:migrate`, then `bun run --cwd packages/server import:convex "$HOME/radium-export.zip"` with the same database and blob configuration you'll use to start the server.

After the import, sign in, unlock your keys, and verify an old chat and its attachments. Check the report for unexpected repairs or drops. Workers enrolled through the old Convex backend need a fresh setup code; see the [Worker setup instructions](../packages/worker/README.md#setup-and-run).

### If the import fails

- **Refusals load no rows or blobs.** Storage and the target schema may already be initialized. Fix the issue in the report (for example a frozen migration, unavailable KEK version, or missing stored file), then retry.
- **A failed run can be re-run as-is.** Blobs written before the row transaction are removed again when it fails, and rows insert in one transaction, so re-running against the same target is safe.
- **Post-commit verification failure is the exception:** if the importer reports that verification failed after rows were committed, wipe the target database and re-run the import from scratch. `--allow-nonempty` is for tests and deliberate recovery, not for resuming a partial import.

## Instance admins

Instance admins administer the whole deployment (Settings → Instance: users, workspaces, jobs, storage, health, audit log). The grant is separate from workspace ownership — being an admin opens no workspace, chat, credential, or telemetry content — and every grant, revoke, and forced sign-out is audit-recorded.

The first admin cannot be created from the web UI (by design, so nobody can self-promote). Create it from the server host, where the server `.env` is available:

```bash
$ bun run admin:grant you@example.com
Granted instance admin to you@example.com (<user id>).
```

Replace the email with a user id if you have one; both forms work. Afterwards, manage grants in the web UI or from the CLI:

```bash
$ bun run admin:list
$ bun run admin:revoke you@example.com
```

Revoking the last remaining admin is refused everywhere except the explicit break-glass form `admin:revoke --revoke-last-admin <userId|email>`, for recovering a locked-out instance from the host.
