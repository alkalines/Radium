# importer

One-shot Convex-export import into Postgres: parses the export ZIP/JSONL, checks preconditions, and maps every table while preserving Convex/Better Auth IDs verbatim and Secret Store bytes byte-for-byte. This is offline tooling, not a request-path domain.

## Start here

- **Entry:** `run.ts` (the import run) and `plan.ts` (dry-run plan); **steps:** `preconditions.ts`, `convex-export.ts`, `zip.ts`.
- **Source cutover:** `legacy-source.ts` authenticates the configured source, waits for its migration runners, and exhausts the ownership verifiers via the operator-only `packages/server/scripts/cutover-convex.ts`.
- **Mappers:** `map-{auth,chats,e2ee,gateway,misc,telemetry,workers,workspaces}.ts`, one per source area; `test-fixture.ts` builds fixture exports for tests.

## Allowed upstream imports

- **Allowed (composition tooling, exempt from the boundary rule):** `db`, `secrets/namespaces`, `ports`, and `limits/adapters` types. The importer deliberately spans domains because it writes their tables; it is wired by operators, never by request handlers.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (persisted-ID and Secret Store invariants); the import itself is tracked by the `import-convex-export` change.

## Tests

- **Primary:** `importer.test.ts`; **also:** `importer-plan.test.ts`.

## Start here, not there

- Start in `plan.ts`/`run.ts` for orchestration and the one `map-*.ts` for a table; do not start here for runtime behaviour questions — this code runs once, offline.
- Do not regenerate or transform IDs/secrets during mapping; verbatim preservation is the contract E2EE AAD depends on.
