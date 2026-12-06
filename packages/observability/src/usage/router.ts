import { z } from "zod";

import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import {
  activityInputSchema,
  activityOutputSchema,
  generationSchema,
  generationsInputSchema,
  listGenerations,
  loadActivity,
} from "./activity";

/**
 * The owner-only Activity reads of `usage.*`, spread into the host's `usage.*` assembly
 * (`packages/server/src/usage/router.ts`) beside the agent-runtime package's `chatCost` and
 * `localSyncs`. Procedure names and shapes are unchanged from the pre-extraction router.
 */
export const usageActivityProcedures = {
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
};
