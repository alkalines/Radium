import {
  LOCAL_USAGE_DAY_PATTERN,
  LOCAL_USAGE_ROWS_PER_REPORT,
  type LocalUsageRow,
  localUsageRowSchema,
} from "contracts/usage/local";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { localUsage, localUsageSyncs } from "platform/db/schema/usage";
import { enqueue, wakeJobRunners } from "platform/jobs/enqueue";
import { workerProcedure } from "../workers/procedures";
import { PRICE_USAGE_JOB } from "./pricing";

/* Local usage storage: Worker uploads of ccusage rows and their sync state (`contracts/usage/local`). */

const usageDay = z.string().regex(LOCAL_USAGE_DAY_PATTERN);
/** Epoch ms a `Date` can hold, so a malformed report fails validation, not the insert. */
const timestamp = z.number().int().nonnegative().max(8.64e15);
// Row keys and labels are already bounded by the shared contract.
const reportRow = localUsageRowSchema.extend({ lastActivity: timestamp });

/** Stored error messages are short status lines for the owner, never logs. */
const MAX_SYNC_ERROR_LENGTH = 300;

/**
 * A stored row differs from the report in its counts or models; Radium's own `estimatedCost` is
 * ignored (the Worker never sends it). jsonb equality ignores key order.
 */
const reportChanged = sql`(
  local_usage.total_tokens <> excluded.total_tokens
  or coalesce(
    (select jsonb_agg(m - 'estimatedCost' order by i)
      from jsonb_array_elements(local_usage.models) with ordinality as e(m, i)),
    '[]'::jsonb
  ) <> excluded.models
)`;

/**
 * Machine procedures of local usage sync, mounted as `worker.localUsage`; every write is scoped to
 * the calling Worker and its workspace.
 */
export const localUsageMachineProcedures = {
  /** The day this Worker has uploaded through, so it re-reads only from there. */
  cursor: workerProcedure.query(async ({ ctx }): Promise<string | null> => {
    const [sync] = await ctx.db
      .select({ syncedThrough: localUsageSyncs.syncedThrough })
      .from(localUsageSyncs)
      .where(eq(localUsageSyncs.workerId, ctx.worker.id))
      .limit(1);
    return sync?.syncedThrough ?? null;
  }),

  /**
   * Upsert one day's session rows from the calling Worker. Unchanged rows keep their content and
   * only advance `synced_at`: when ccusage started reading the logs, so turns that ended before it
   * are inside these rows (`isTurnCovered`). Every successful read moves it forward, so a turn
   * whose tokens were already read but ended after that read is covered by the next one. Rows
   * with a model nobody priced yet are priced by `usage:price` after commit.
   */
  report: workerProcedure
    .input(
      z.object({
        day: usageDay,
        syncedAt: timestamp,
        rows: z.array(reportRow).max(LOCAL_USAGE_ROWS_PER_REPORT),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const syncedAt = new Date(Math.min(input.syncedAt, Date.now()));
      // One row per key: INSERT ... ON CONFLICT cannot update the same row twice.
      const rows = new Map<string, LocalUsageRow>();
      for (const row of input.rows) rows.set(`${row.agent}\0${row.sessionId}`, row);
      if (rows.size === 0) return;

      const enqueued = await ctx.db.transaction(async (tx) => {
        const written = await tx
          .insert(localUsage)
          .values(
            [...rows.values()].map((row) => ({
              workerId: ctx.worker.id,
              agent: row.agent,
              sessionId: row.sessionId,
              day: input.day,
              workspaceId: ctx.worker.workspaceId,
              syncedAt,
              lastActivity: new Date(row.lastActivity),
              totalTokens: row.totalTokens,
              models: row.models,
            })),
          )
          .onConflictDoUpdate({
            target: [localUsage.workerId, localUsage.sessionId, localUsage.day, localUsage.agent],
            set: {
              syncedAt: sql`case when ${reportChanged} then excluded.synced_at
                else greatest(local_usage.synced_at, excluded.synced_at) end`,
              lastActivity: sql`case when ${reportChanged} then excluded.last_activity
                else local_usage.last_activity end`,
              totalTokens: sql`excluded.total_tokens`,
              models: sql`case when ${reportChanged} then excluded.models
                else local_usage.models end`,
            },
          })
          .returning({
            workerId: localUsage.workerId,
            sessionId: localUsage.sessionId,
            day: localUsage.day,
            agent: localUsage.agent,
            // A row waiting for a lookup is released by it; otherwise price models that have
            // neither ccusage's cost nor Radium's estimate (new, changed, or a failed earlier run).
            unpriced: sql<boolean>`${localUsage.priceKey} is null and exists (
              select 1 from jsonb_array_elements(${localUsage.models}) as m
              where m->>'cost' is null and m->>'estimatedCost' is null
            )`,
          });

        const unpriced = written
          .filter((row) => row.unpriced)
          .map(({ unpriced: _, ...key }) => key);
        if (unpriced.length === 0) return false;
        await enqueue(tx, { type: PRICE_USAGE_JOB, payload: { local: unpriced } });
        return true;
      });
      if (enqueued) await wakeJobRunners(ctx.bus);
    }),

  /** Record the end of a sync: advance the cursor, or keep it and store a short error. */
  finish: workerProcedure
    .input(
      z.object({
        syncedThrough: usageDay.optional(),
        error: z.string().max(4096).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .insert(localUsageSyncs)
        .values({
          workerId: ctx.worker.id,
          workspaceId: ctx.worker.workspaceId,
          syncedThrough: input.syncedThrough ?? null,
          lastSyncAt: new Date(),
          error: input.error?.slice(0, MAX_SYNC_ERROR_LENGTH) || null,
        })
        .onConflictDoUpdate({
          target: localUsageSyncs.workerId,
          set: {
            lastSyncAt: sql`excluded.last_sync_at`,
            syncedThrough: sql`coalesce(excluded.synced_through, local_usage_syncs.synced_through)`,
            error: sql`excluded.error`,
          },
        });
    }),
};
