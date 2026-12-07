# Platform — Delta (importer)

## ADDED Requirements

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
