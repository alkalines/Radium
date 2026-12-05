import { asRecord, reqBool, reqString, rowWhere, tableRows } from "./convex-export";
import { addIssue, mapRow, type ImportContext } from "./plan";

/**
 * T11.1 preconditions, checked against the export itself before any row is mapped:
 *
 * 1. The ownership backfill (`migrations.ts runAll`) ran: the migrations component in the export
 *    records every step done. The paginated `verify*` queries leave no trace in an export, so the
 *    importer re-derives their essential checks from the data while mapping (every workspace FK
 *    must resolve) and again after the load.
 * 2. The E2EE cutover finished: `e2ee_migration_state.cutoverComplete` is set.
 * 3. No row still needs `legacyContent` custody: the new schema has nowhere to put historical
 *    boxes (their AAD differs from every native envelope), so any remaining `legacyContent`
 *    outside workspace/project names — which transplant byte-for-byte into the sealed-name
 *    columns — refuses the import.
 *
 * Every refusal points at the Convex runbooks (`docs/deployment.md` E2EE Phase 9 rollout and
 * `docs/deprecated/Radium_Gateway/Ownership.md` verification) rather than a partial import.
 */

const RUNBOOK =
  "Finish the run on Convex first (docs/deprecated/Radium_Gateway/Ownership.md verification and " +
  "docs/deployment.md E2EE Phase 9 rollout), then export again.";

export const OWNERSHIP_STEPS = [
  "workspacesFromBalances",
  "workspacesFromSettings",
  "mcpServersToWorkspaces",
  "workspaceConfigurations",
  "workspaceCredentials",
  "apiKeysFromKeys",
  "chatroomSettingsToWorkspaces",
  "chatsToWorkspaces",
  "completionsToWorkspaces",
  "tracesToWorkspaces",
  "spansToWorkspaces",
] as const;

/**
 * Imported tables whose rows may carry a `legacyContent` box. Boxes on tables the new schema
 * does not carry (ACP frames, legacy traces, routing sessions, …) are dropped with those tables
 * and do not block the import; boxes here have no native field to transplant into.
 */
const CARRIED_LEGACY_TABLES = [
  "aisdk_chats",
  "chat_files",
  "chat_messages",
  "notifications",
  "projects",
  "telemetry_blobs",
  "telemetry_nodes",
  "telemetry_sessions",
  "workspaces",
] as const;

function checkOwnershipBackfill(ctx: ImportContext): void {
  const rows = tableRows(ctx.data, "migrations:migrations");
  const done = new Set<string>();
  for (const row of rows) {
    const where = rowWhere("migrations", row);
    mapRow(ctx, where, () => {
      const name = reqString(row, where, "name");
      const isDone = reqBool(row, where, "isDone");
      if (row.error !== undefined) {
        addIssue(ctx, where, `migration ${name} ended with an error`);
        return;
      }
      if (isDone) done.add(name);
    });
  }
  for (const step of OWNERSHIP_STEPS) {
    const recorded = [...done].some((name) => name === step || name.endsWith(`:${step}`));
    if (!recorded) {
      addIssue(
        ctx,
        "migrations",
        `ownership backfill step ${step} has no completed record in the export. ${RUNBOOK}`,
      );
    }
  }
}

function checkCutover(ctx: ImportContext): void {
  const states = tableRows(ctx.data, "e2ee_migration_state");
  const state = states.find((row) => row.key === "global");
  if (!state) {
    addIssue(
      ctx,
      "e2ee_migration_state",
      `no E2EE migration state row: the cutover never started on this deployment. ${RUNBOOK}`,
    );
    return;
  }
  const where = rowWhere("e2ee_migration_state", state);
  mapRow(ctx, where, () => {
    if (state.cutoverComplete !== true) {
      addIssue(
        ctx,
        where,
        `E2EE cutover is not complete (cutoverComplete is not true). ${RUNBOOK}`,
      );
    }
    if (state.frozen === true) {
      addIssue(ctx, where, "E2EE migration is still frozen; finish the cutover on Convex first.");
    }
  });
}

/**
 * Counts remaining `legacyContent` boxes per table and kind. Workspace/project boxes sealed to
 * the workspace member key are the one legal remainder (they become the sealed name); everything
 * else needs custody release or resealing on Convex first.
 */
function checkLegacyContent(ctx: ImportContext): void {
  for (const table of CARRIED_LEGACY_TABLES) {
    const byKind = new Map<string, number>();
    for (const row of tableRows(ctx.data, table)) {
      if (row.legacyContent === undefined) continue;
      const where = rowWhere(table, row);
      mapRow(ctx, where, () => {
        const box = asRecord(where, "legacyContent", row.legacyContent);
        const kind = typeof box.kind === "string" ? box.kind : "<unknown>";
        byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
      });
    }
    for (const [kind, count] of byKind) {
      if ((table === "workspaces" || table === "projects") && kind === "workspace_member") {
        continue;
      }
      addIssue(
        ctx,
        table,
        `${count} row(s) still hold legacyContent (kind ${kind}) and cannot be imported. ${RUNBOOK}`,
      );
    }
  }

  const carried = new Set<string>(CARRIED_LEGACY_TABLES);
  const custodyTables = new Set<string>();
  for (const entry of tableRows(ctx.data, "e2ee_legacy_custody")) {
    if (typeof entry.table === "string" && carried.has(entry.table)) {
      custodyTables.add(entry.table);
    }
  }
  if (custodyTables.size > 0) {
    addIssue(
      ctx,
      "e2ee_legacy_custody",
      `rows in ${[...custodyTables].sort().join(", ")} still need legacy custody. ${RUNBOOK}`,
    );
  }
  const storageTables = new Set<string>();
  for (const entry of tableRows(ctx.data, "e2ee_legacy_storage")) {
    if (typeof entry.table === "string" && carried.has(entry.table)) {
      storageTables.add(entry.table);
    }
  }
  if (storageTables.size > 0) {
    addIssue(
      ctx,
      "e2ee_legacy_storage",
      `legacy envelopes for ${[...storageTables].sort().join(", ")} still live in file storage. ${RUNBOOK}`,
    );
  }
}

/** Runs every T11.1 precondition against the export, collecting all refusals. */
export function checkPreconditions(ctx: ImportContext): void {
  checkOwnershipBackfill(ctx);
  checkCutover(ctx);
  checkLegacyContent(ctx);
}
