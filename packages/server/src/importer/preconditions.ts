import { reqBool, reqString, rowWhere, tableRows } from "./convex-export";
import { addIssue, mapRow, type ImportContext } from "./plan";

/**
 * T11.1 preconditions, checked against the export itself before any row is mapped:
 *
 * 1. No migration step recorded an error or is still unfinished (`isDone` false): an export
 *    taken before `migrations.ts runAll` completed refuses here, before any row is mapped.
 *    Absent step records alone do not refuse — deployments that created workspaces natively
 *    have few or none — and whether the ownership backfill actually *ran* is still re-derived
 *    from the data while mapping (every workspace FK must resolve; unattributable rows refuse
 *    or drop by table policy), since records alone prove nothing about the rows.
 * 2. The E2EE migration is not frozen: a frozen export is a mid-migration snapshot whose rows
 *    are still being sealed on Convex, so it cannot be imported consistently.
 *
 * Legacy plaintext and custody boxes no longer refuse the import: the importer custody-seals
 * plaintext and carries custody boxes into sidecars (see `plan.ts`), released later when native
 * keys appear.
 *
 * Every refusal points at the Convex runbooks (the preserved E2EE Phase 9 rollout in
 * `docs/deprecated/deployment.md` and `docs/deprecated/Radium_Gateway/Ownership.md` verification)
 * rather than a partial import.
 */

const RUNBOOK =
  "Finish the run on Convex first (docs/deprecated/Radium_Gateway/Ownership.md verification and " +
  "docs/deprecated/deployment.md E2EE Phase 9 rollout), then export again.";

function checkMigrationErrors(ctx: ImportContext): void {
  for (const row of tableRows(ctx.data, "migrations:migrations")) {
    const where = rowWhere("migrations", row);
    mapRow(ctx, where, () => {
      const name = reqString(row, where, "name");
      const isDone = reqBool(row, where, "isDone");
      if (!isDone) {
        addIssue(ctx, where, `migration ${name} has not finished. ${RUNBOOK}`);
      }
      if (row.error !== undefined && row.error !== null) {
        addIssue(ctx, where, `migration ${name} ended with an error. ${RUNBOOK}`);
      }
    });
  }
}

function checkNotFrozen(ctx: ImportContext): void {
  const states = tableRows(ctx.data, "e2ee_migration_state");
  const state = states.find((row) => row.key === "global");
  if (!state) return;
  const where = rowWhere("e2ee_migration_state", state);
  mapRow(ctx, where, () => {
    if (state.frozen === true) {
      addIssue(
        ctx,
        where,
        `E2EE migration is frozen mid-run; unfreeze or finish the cutover on Convex, then export again. ${RUNBOOK}`,
      );
    }
  });
}

/** Runs every T11.1 precondition against the export, collecting all refusals. */
export function checkPreconditions(ctx: ImportContext): void {
  checkMigrationErrors(ctx);
  checkNotFrozen(ctx);
}
