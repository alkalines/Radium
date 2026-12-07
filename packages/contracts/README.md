# contracts

Zod schemas, shared types and pure domain helpers imported by `packages/server`, `apps/web` and `packages/worker`. No database, runtime or client code. One module per domain under `src/` (`src/logging.ts`, `src/workspaces/settings.ts`, …), imported as `contracts/<path>` without an extension.

See [docs/deprecated/tasks/14_Backend_Rewrite.md](../../docs/deprecated/tasks/14_Backend_Rewrite.md#package-layout).
