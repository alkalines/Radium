# Platform — Delta (importer)

## ADDED Requirements

### Requirement: Import refuses incomplete preconditions

The importer SHALL refuse to run unless the Convex ownership backfill and
E2EE cutover are complete and no rows require legacy custody; on refusal it
SHALL print the Convex runbook pointer and import nothing.

#### Scenario: Backfill incomplete

- **WHEN** an export is taken before `migrations.ts runAll` + verification checks complete
- **THEN** the importer refuses and no rows are written

### Requirement: Imported identities and secrets are verbatim

Imported rows SHALL keep Convex `_id` and Better Auth ids exactly; Secret
Store rows SHALL copy byte-for-byte with identical namespaces and key
versions. Legacy secret namespaces dropped by the new schema are reported
and skipped, never silently renamed.

#### Scenario: Old chat decrypts after import

- **WHEN** a real non-production export is imported and an old chat is opened
- **THEN** its sealed content decrypts with the imported keys

### Requirement: Sealed names replace plaintext at import

`legacyContent` of kind `workspace_member` SHALL become name boxes
(`name_box`/`name_key_id`/`name_epoch`); plaintext name/icon are dropped.
A non-default plaintext name with no sealed box SHALL refuse the import.
`projects.userId` pointing at a missing user becomes null; project folders
become `project_folders` rows.

#### Scenario: Unsealed non-default name

- **WHEN** an export contains a workspace with a custom plaintext name and no sealed box
- **THEN** the importer refuses that workspace rather than dropping its name

### Requirement: Import is verified before trust

After loading, the importer SHALL check per-table counts and cross-table
edges (orphans, wrap coverage, epoch currency) and report them; the
operator verifies a real export end to end before cutover.

#### Scenario: Count mismatch reported

- **WHEN** an imported table's count differs from the export
- **THEN** verification fails loudly with the table and both counts
