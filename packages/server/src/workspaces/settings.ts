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
  /** The workspace's effective Chatroom defaults, for the owner and every member. */
  settings: workspaceProcedure.output(workspaceDefaultsSchema).query(({ ctx }) => {
    return workspaceDefaultsSchema.parse(ctx.workspace.settings);
  }),

  /** Changes the defaults validated here (Chain of Thought, system prompt, Worker tools). Owner. */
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
