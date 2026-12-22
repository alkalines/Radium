import {
  workspaceDefaultsSchema,
  workspaceSettingsUpdateSchema,
} from "contracts/workspaces/settings";

import { workspaceSettings } from "../db/schema/workspaces";
import { invalidate } from "../live/invalidations";
import type { Database } from "../ports/types";
import { workspaceAudience } from "./access";
import { ownedWorkspaceProcedure, workspaceProcedure } from "./procedures";

/** Stored settings columns a writer may change. */
export type WorkspaceSettingsPatch = Partial<
  Omit<typeof workspaceSettings.$inferInsert, "workspaceId" | "createdAt">
>;

/**
 * Applies an owner's partial settings change in one statement: creates the workspace's row on
 * the first write, otherwise changes only the given columns. Callers authorize the owner and
 * validate the values first; domains whose settings reference their own tables (models, MCP
 * servers, routing, limits, telemetry) call this from their own procedures. `db` may be a
 * transaction.
 */
export async function writeWorkspaceSettings(
  db: Database,
  workspaceId: string,
  patch: WorkspaceSettingsPatch,
): Promise<void> {
  if (Object.values(patch).every((value) => value === undefined)) return;

  await db
    .insert(workspaceSettings)
    .values({ ...patch, workspaceId })
    .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: patch });
}

/** Query key of {@link settingsProcedures}`.settings` for one workspace. */
export function settingsKey(workspace: string) {
  return { path: ["workspaces", "settings"], input: { workspace } };
}

export const settingsProcedures = {
  /**
   * The workspace's effective Chatroom defaults, for the owner and every member. A default,
   * title, or decisions title model the workspace can no longer route (provider removed,
   * disabled, no credential) reads as `null`; the stored choice comes back once it is routable
   * again. Routability is
   * the gateway domain's catalogue decision, reached through the host-injected
   * `ctx.routableModels` port (its settings writer validates the same way on write); without
   * a gateway wired, the stored choice reads back as-is.
   */
  settings: workspaceProcedure.output(workspaceDefaultsSchema).query(async ({ ctx }) => {
    const { defaultModel, titleModel, titleDecisionsModel } = ctx.workspace.settings;
    const chosen = [defaultModel, titleModel, titleDecisionsModel].filter(
      (model) => model !== null,
    );
    const routable = ctx.routableModels
      ? await ctx.routableModels(ctx.db, ctx.workspace.id, chosen)
      : new Set(chosen);

    return workspaceDefaultsSchema.parse({
      ...ctx.workspace.settings,
      defaultModel: defaultModel !== null && routable.has(defaultModel) ? defaultModel : null,
      titleModel: titleModel !== null && routable.has(titleModel) ? titleModel : null,
      titleDecisionsModel:
        titleDecisionsModel !== null && routable.has(titleDecisionsModel)
          ? titleDecisionsModel
          : null,
    });
  }),

  /**
   * Changes the defaults validated here (Chain of Thought, system prompt, Worker tools, response
   * format, interactive HTML views). Owner.
   */
  updateSettings: ownedWorkspaceProcedure
    .input(workspaceSettingsUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      const { workspace, ...patch } = input;
      await writeWorkspaceSettings(ctx.db, workspace, patch);
      await invalidate(ctx.kv, await workspaceAudience(ctx.db, ctx.workspace), [
        settingsKey(workspace),
      ]);
    }),
};
