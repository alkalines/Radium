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
- **Secrets**: rows copied byte-for-byte (envelope scheme unchanged), including rows still under legacy namespaces the new schema dropped (`provider:`, `balance:…:tools`, `mcp:`): they are unreachable on the new server, kept for audit/rotation, and counted in the report; none are silently renamed or re-encrypted.
- **Workers import** (reverses the earlier re-enroll decision): identities, keys, enrollment receipts, presence temp directories, Gateway access columns, Worker API keys, E2EE key sets/pairings and project folders transplant against the `workers` table, so an existing Worker recovers its identity by key proof against its imported enrollment receipt. The component public-key storage form (`material` is already the canonical JWK JSON both servers store) and the SHA-512 API-key hash are unchanged, making the transplant byte-for-byte. Ephemeral reports (agent availability, challenges, live tasks) are not carried and are re-reported after cutover; per-chat Worker selections transplant, while ACP bindings still drop (sessions are rebuilt on the Worker).
- **Re-run safety**: the target must be empty unless `--allow-nonempty` is passed, and primary-key collisions always refuse. Planning refuses before anything is written, blobs written before the row transaction are removed again when it fails, and all rows insert in one transaction — so a refused or failed import can be re-run against the same target as-is. The one exception is a post-commit verification failure (rows committed but checks failed): wipe the target database and re-run; `--allow-nonempty` exists for tests and deliberate recovery, not as a resume mechanism.
- **Custody at import, release at unlock** (reverses the earlier refuse-custody decision): the one-shot migration is the moment legacy plaintext is still readable in the export, so the importer seals it to the deployment custody key (legacy AAD `legacy-v1`, `pad: "content"`, payload = the same JSON field subsets Convex's Phase 9 adapters sealed) into a generic `e2ee_legacy_custody` sidecar table, and carries existing custody boxes byte-for-byte into the same table (storage-backed envelopes inlined into the box column; the separate Convex storage-index table is not ported). The custody seed comes from the imported `e2ee:custody/seed` Secret Store row when present and is created at import otherwise (key id derived from its public key; carried Convex boxes keep their own key ids). Release runs server-side when native keys appear — chat custody converts to native sealed title/queue/messages (existing `sealChatTitle`/`sealChatMessages`) after chat-key creation, name custody converts to name boxes after workspace-epoch creation — and deletes the sidecar; a failed release leaves the sidecar and never blocks key creation. Telemetry/notification/file sidecars carry without release in this change. The ownership backfill remains a precondition (attribution needs it); the E2EE cutover-complete precondition is dropped because custody sealing is now the importer's job, but a frozen migration state still refuses (a mid-freeze export is inconsistent).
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
