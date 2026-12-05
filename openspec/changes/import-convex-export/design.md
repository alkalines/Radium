# Design

## Context

One-shot importer, run by the operator against a `convex export` ZIP before
first boot of the new server on real data. Lives as a host script in the
server package (it needs every domain's tables); domain packages are not
involved in the import mapping except through their schemas.

## Decisions

- **Verbatim identity**: PKs are text; imported `_id`/Better Auth ids are
  copied unchanged (E2EE AAD binds them — specs/platform, specs/e2ee).
  No ID remapping anywhere in the importer.
- **Sealed names**: plaintext `name`/`icon` columns do not exist in the new
  schema. `workspace_member` legacy content becomes name boxes; a
  non-default plaintext name without a box is a hard refusal, not a silent
  drop (the name would be unrecoverable).
- **Secrets**: rows copied byte-for-byte (envelope scheme unchanged).
  Legacy namespaces that the new schema dropped are reported and skipped;
  none are silently re-encrypted under new names.
- **No Worker import**: enrollment rows are not migrated (T8 decision);
  operators re-enroll and re-pair Workers after cutover.
- **Verification before trust**: counts + edge checks run in the same
  process after load; a failed check leaves the database untouched-by-trust
  (operator restores from pre-import dump) — the importer never partially
  "fixes up" data.

## Risks

- Export format drift: pin the importer to the export shape tested against;
  refuse unknown table sets rather than guessing.
- Very large exports: stream/copy in batches per table; keep memory bounded
  by the largest single blob (20 MiB cap already applies to uploads, not
  necessarily to legacy storage — measure before assuming).
