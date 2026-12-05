import { isTurnCovered, utcDay } from "contracts/usage/local";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { authorizeChat, chatInput } from "chatroom/chats/access";
import { acpSessions } from "platform/db/schema/acp";
import { acpUsage, localUsage, localUsageSyncs } from "platform/db/schema/usage";
import { router } from "platform/trpc/init";
import { sessionProcedure } from "platform/trpc/procedures";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import {
  activityInputSchema,
  activityOutputSchema,
  generationSchema,
  generationsInputSchema,
  listGenerations,
  loadActivity,
} from "./activity";

/** Rows read per cost source; a Session past this is summed over its newest rows only. */
const COST_ROWS_PER_SOURCE = 1000;
/** Workers listed per workspace in the sync status. */
const MAX_LOCAL_SYNCS = 100;

const chatCostSchema = z
  .object({ cost: z.number(), steps: z.number(), unknown: z.number(), pending: z.number() })
  .nullable();

const localSyncSchema = z.object({
  workerId: z.string(),
  /** Epoch ms. */
  lastSyncAt: z.number(),
  syncedThrough: z.string().optional(),
  error: z.string().optional(),
});

/** Cost sums of a set of Gateway completions. */
type CompletionSum = { steps: number; unknown: number; cost: number };

/**
 * Browser usage reads, mounted as `usage`: Session cost totals for chat readers and the owner's
 * local usage sync status.
 */
export const usageRouter = router({
  /**
   * Estimated total cost of one Session, built-in or ACP, for anyone who can read it (the same
   * audience as the per-message Gateway cost and the agent-reported cost already shown there);
   * `null` for everyone else, so the Session header renders without an error.
   *
   * Built-in Sessions sum their Gateway completions. ACP Sessions also sum the direct Gateway
   * calls their agent tagged with its session id, then, for days without such calls, the local
   * rows ccusage read for that session id, plus the turns those rows do not cover yet
   * (`isTurnCovered`), so an agent ccusage cannot read still has a total. `steps` counts what was
   * summed; `unknown` and `pending` say how much of the total is missing. Bounded to the newest
   * 1,000 rows of each source.
   */
  chatCost: sessionProcedure
    .input(chatInput)
    .output(chatCostSchema)
    .query(async ({ ctx, input }) => {
      const access = await authorizeChat(ctx.db, input.chatId, ctx.identity.id);
      if (!access) return null;

      const [[builtIn], [session]] = await Promise.all([
        ctx.db.execute<CompletionSum>(sql`
          select count(*)::int as steps, (count(*) filter (where cost is null))::int as unknown,
            coalesce(sum(cost), 0)::float8 as cost
          from (
            select cost from chat_completions where chat_id = ${input.chatId}
            order by created_at desc limit ${COST_ROWS_PER_SOURCE}
          ) as c
        `),
        ctx.db
          .select({ workerId: acpSessions.workerId, sessionId: acpSessions.sessionId })
          .from(acpSessions)
          .where(eq(acpSessions.chatId, input.chatId))
          .limit(1),
      ]);
      const summary = {
        cost: builtIn?.cost ?? 0,
        steps: builtIn?.steps ?? 0,
        unknown: builtIn?.unknown ?? 0,
        pending: 0,
      };
      if (!session) return summary;

      const sessionId = session.sessionId;
      const [gatewayDays, localRows, turns] = await Promise.all([
        sessionId
          ? ctx.db.execute<CompletionSum & { day: string }>(sql`
              select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
                count(*)::int as steps, (count(*) filter (where cost is null))::int as unknown,
                coalesce(sum(cost), 0)::float8 as cost
              from (
                select created_at, cost from chat_completions
                where workspace_id = ${access.workspace.id} and client_session = ${sessionId}
                  and chat_id is null
                order by created_at desc limit ${COST_ROWS_PER_SOURCE}
              ) as c
              group by 1
            `)
          : [],
        sessionId
          ? ctx.db
              .select({
                day: localUsage.day,
                syncedAt: localUsage.syncedAt,
                models: localUsage.models,
                priceKey: localUsage.priceKey,
              })
              .from(localUsage)
              .where(
                and(eq(localUsage.workerId, session.workerId), eq(localUsage.sessionId, sessionId)),
              )
              .orderBy(desc(localUsage.day))
              .limit(COST_ROWS_PER_SOURCE)
          : [],
        ctx.db
          .select({
            endedAt: acpUsage.endedAt,
            pricingStatus: acpUsage.pricingStatus,
            cost: acpUsage.cost,
          })
          .from(acpUsage)
          .where(eq(acpUsage.chatId, input.chatId))
          .orderBy(desc(acpUsage.endedAt))
          .limit(COST_ROWS_PER_SOURCE),
      ]);

      // Exact Gateway figures replace the agent's own records for the days they cover.
      const coveredDays = new Set<string>();
      for (const day of gatewayDays) {
        coveredDays.add(day.day);
        summary.steps += day.steps;
        summary.unknown += day.unknown;
        summary.cost += day.cost;
      }

      const coverage = localRows.map((row) => ({ day: row.day, syncedAt: row.syncedAt.getTime() }));
      for (const row of localRows) {
        if (coveredDays.has(row.day)) continue;
        for (const model of row.models) {
          const cost = model.cost ?? model.estimatedCost;
          summary.steps += 1;
          if (cost === undefined && row.priceKey) summary.pending += 1;
          else if (cost === undefined) summary.unknown += 1;
          summary.cost += cost ?? 0;
        }
      }

      for (const turn of turns) {
        const endedAt = turn.endedAt.getTime();
        if (isTurnCovered(coverage, endedAt) || coveredDays.has(utcDay(endedAt))) continue;
        summary.steps += 1;
        if (turn.pricingStatus === "pending") summary.pending += 1;
        else if (turn.cost === null) summary.unknown += 1;
        summary.cost += turn.cost ?? 0;
      }
      return summary;
    }),

  /**
   * Owner-only Activity: Gateway traffic plus, unless `sources` is `gateway`, ACP turns and local
   * CLI usage, by day, model, harness, Project and API key (see `loadActivity`). Project names are
   * sealed, so Projects come as ids for the client to name.
   */
  activity: ownedWorkspaceProcedure
    .input(activityInputSchema)
    .output(activityOutputSchema)
    .query(({ ctx, input }) => loadActivity(ctx.db, ctx.workspace, input)),

  /**
   * Owner-only per-request Gateway metadata (newest first, default 100, at most 200) for the logs
   * panel. Chats the owner cannot read are excluded, like in Activity.
   */
  generations: ownedWorkspaceProcedure
    .input(generationsInputSchema)
    .output(z.array(generationSchema))
    .query(({ ctx, input }) => listGenerations(ctx.db, ctx.workspace, input.limit)),

  /** Owner-only sync state of each Worker that has uploaded local usage, for Activity. */
  localSyncs: ownedWorkspaceProcedure.output(z.array(localSyncSchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(localUsageSyncs)
      .where(eq(localUsageSyncs.workspaceId, ctx.workspace.id))
      .orderBy(asc(localUsageSyncs.workerId))
      .limit(MAX_LOCAL_SYNCS);
    return rows.map((row) => ({
      workerId: row.workerId,
      lastSyncAt: row.lastSyncAt.getTime(),
      ...(row.syncedThrough ? { syncedThrough: row.syncedThrough } : {}),
      ...(row.error ? { error: row.error } : {}),
    }));
  }),
});
