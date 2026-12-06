# Platform

## Purpose

Process-wide foundations every domain builds on: runtime ports (Postgres,
Valkey, blobs, jobs), boot/config validation, authentication (Better Auth +
OPAQUE), the Secret Store, files, the jobs outbox, operational logging, and
the persisted-ID invariants. Seeded from the as-built backend rewrite
(formerly `docs/deprecated/tasks/14_Backend_Rewrite.md` T1–T2); that document is now a
preserved original under `docs/deprecated/tasks/14_Backend_Rewrite.md`.

## Requirements

### Requirement: Runtime ports hide the runtime

Domain code SHALL depend only on the `db`, `kv`, `bus`, `blobs` and jobs
ports, never on `Bun.*` or Node APIs directly. The runtime adapter is picked
once at process start; Bun and Node adapters MUST behave identically,
including cross-adapter wake-ups on the bus.

#### Scenario: Same test passes on both adapters

- **WHEN** the port test suite runs against the Bun adapter and the Node adapter
- **THEN** behavior (including bus publish/subscribe across adapters) is identical

### Requirement: Boot fails fast on invalid configuration

The server SHALL refuse to serve traffic when `SECRET_STORE_KEYS` is invalid,
the OPAQUE server setup does not validate, or the Worker issuer key pair is
mismatched. A partial pair (only one Worker issuer key) MUST fail boot.

#### Scenario: Mismatched Worker issuer keys

- **WHEN** only `WORKER_AUTH_PRIVATE_JWK` or only `WORKER_AUTH_JWKS` is set
- **THEN** boot fails instead of starting with Workers silently refused

### Requirement: Secret Store format is preserved byte-for-byte

Secrets SHALL use the existing envelope scheme (AES-256-GCM per-secret DEK
wrapped by versioned KEKs, AAD binding namespace and name) so imported rows
decrypt unchanged. Namespace strings (`workspace:{ws}:provider:{p}`,
`…:tools`, `…:mcp:{id}`, `subscription:openai-codex`, `e2ee:custody`) are
protocol constants. Client-facing reads MUST never return secret values
(write-only, masked previews only).

#### Scenario: Imported Convex-format row round-trips

- **WHEN** a fixture row encrypted by the Convex component format is loaded
- **THEN** `get` returns the original plaintext with the same key versions

### Requirement: Jobs are transactional outbox entries

Work enqueued from a mutation SHALL be written as an outbox row in the
caller's Postgres transaction (never fire-and-forget after commit). The
runner claims with `FOR UPDATE SKIP LOCKED` under a lease, retries with
backoff, and handlers MUST be idempotent for at least-least-once delivery.

#### Scenario: Rollback discards the job

- **WHEN** the enqueuing transaction rolls back
- **THEN** no job row exists and no handler runs

### Requirement: Files go through the blobs port with authorized downloads

Uploads SHALL be capped (20 MiB) and stored through the `blobs` port (`fs`
default, S3-compatible optional) without domain code knowing the driver.
Downloads SHALL require authorization (`GET /api/files/:id`); there are no
unauthenticated storage URLs.

#### Scenario: Non-member cannot download

- **WHEN** a user who is not a workspace member (or, later, not a reader of any referencing chat) requests a file
- **THEN** the server refuses the download

### Requirement: Imported IDs are preserved verbatim

Primary keys SHALL be `text`. Imported rows keep their Convex `_id` and
Better Auth `id` strings exactly (E2EE AAD and Worker signatures bind them);
new rows use UUIDv7 strings. No old→new ID remapping is permitted.

#### Scenario: Imported chat ID is unchanged

- **WHEN** a chat imported from a Convex export is opened
- **THEN** its ID equals the export's `_id` and its sealed content still verifies

### Requirement: Authentication works over cookie sessions on one origin

Better Auth (Drizzle adapter, cookie sessions, Valkey secondary storage with
Postgres fallback) SHALL serve `/api/auth/*` on the shared origin. OPAQUE
sign-up/sign-in MUST work end to end, including the classic-credential
fallback hint for classic-only accounts. `OPAQUE_SERVER_SETUP` never rotates.

#### Scenario: Classic-only account signs in

- **WHEN** a classic-only account signs in over OPAQUE
- **THEN** the server answers `CLASSIC_CREDENTIAL` and the client completes sign-in via email/password, after which OPAQUE attaches

### Requirement: Operational logging is bounded and non-fatal

Client log ingest SHALL be rate-limited and stored in `log_events` without
secrets, prompts, or responses by default. Logging failures MUST NOT fail
the originating operation.

#### Scenario: Ingest over its limit

- **WHEN** a client exceeds the logging ingest rate limit
- **THEN** ingest throws `TOO_MANY_REQUESTS` and application requests are unaffected

### Requirement: Import refuses incomplete preconditions

The importer SHALL refuse to run unless the Convex ownership backfill is
complete and the E2EE migration is not frozen mid-run; on refusal it SHALL
print the Convex runbook pointer and import nothing. Rows that still hold
legacy plaintext or custody boxes do not refuse the import (see the custody
requirement below).

#### Scenario: Backfill incomplete

- **WHEN** an export is taken before `migrations.ts runAll` + verification checks complete
- **THEN** the importer refuses and no rows are written

### Requirement: Legacy plaintext is custody-sealed at import and released on unlock

Rows carrying historical plaintext (chat titles, queued prompts, messages,
names and icons) SHALL be sealed to the deployment custody key during the
import and stored as custody sidecars; existing custody boxes SHALL carry
verbatim into the same sidecars. When native keys appear, the server SHALL
release the content into native sealed fields and delete the sidecar;
until then it stays encrypted, never plaintext in the new database.

#### Scenario: Plaintext chat survives import and releases on key creation

- **WHEN** an export contains a plaintext chat with a title and messages, it is imported, and its creator then creates the chat's first key epoch
- **THEN** the imported database holds custody sidecars (no plaintext), and after key creation the chat has native sealed title and messages that decrypt, with the sidecars gone

#### Scenario: Custody box carries and releases

- **WHEN** an export row holds a custody `legacyContent` box
- **THEN** the box imports byte-for-byte as a custody sidecar and releases under the same rule once a native key exists

### Requirement: Imported identities and secrets are verbatim

Imported rows SHALL keep Convex `_id` and Better Auth ids exactly; Secret
Store rows SHALL copy byte-for-byte with identical namespaces and key
versions. Rows still under legacy secret namespaces dropped by the new
schema SHALL copy verbatim, be reported, and stay unreachable — never
silently renamed or re-encrypted.

#### Scenario: Old chat decrypts after import

- **WHEN** a real non-production export is imported and an old chat is opened
- **THEN** its sealed content decrypts with the imported keys

### Requirement: Sealed names replace plaintext at import

`legacyContent` of kind `workspace_member` SHALL become name boxes
(`name_box`/`name_key_id`/`name_epoch`); plaintext name/icon are dropped
from the native columns. A non-default plaintext name with no sealed box
SHALL be custody-sealed at import and released to a name box when the
workspace member key appears (see the custody requirement above).
`projects.userId` pointing at a missing user becomes null; project folders
become `project_folders` rows.

#### Scenario: Unsealed non-default name

- **WHEN** an export contains a workspace with a custom plaintext name and no sealed box
- **THEN** the importer custody-seals the name rather than dropping it, and the workspace imports nameless until release

### Requirement: Imported Workers keep their folders and keys

Worker identities SHALL import with their component ids, public-key material,
thumbprints and enrollment receipts verbatim, so an existing Worker recovers
its identity by key proof after cutover. Project folders SHALL become
`project_folders` rows against the imported Workers, with `defaultWorkerId`
as `is_default`; a folder naming a Worker that was not imported is dropped
and counted, never invented.

#### Scenario: Project folder survives import

- **WHEN** an export contains a Worker, its completed enrollment, and a project folder naming it as default
- **THEN** the imported `project_folders` row names that Worker with `is_default` set, and the Worker row carries the same key id and thumbprint as the export

### Requirement: Import is verified before trust

After loading, the importer SHALL check per-table counts and cross-table
edges (orphans, wrap coverage, epoch currency) and report them; the
operator verifies a real export end to end before cutover.

#### Scenario: Count mismatch reported

- **WHEN** an imported table's count differs from the export
- **THEN** verification fails loudly with the table and both counts
