import { z } from "zod";

import { sealedNameSchema } from "../workspaces/names";

/** Projects per workspace. */
export const MAX_PROJECTS_PER_WORKSPACE = 200;

/**
 * One Project as listed to a workspace owner or member, oldest first (names are sealed, so
 * clients sort by the opened name). `canManage`: the caller created it or owns the workspace.
 */
export const projectSummarySchema = z.object({
  id: z.string(),
  /** Epoch milliseconds. */
  createdAt: z.number(),
  /** Tile color name; `null` or unknown names render the default. */
  color: z.string().nullable(),
  /** Sealed name and icon; `null` renders the default name and icon. */
  sealedName: sealedNameSchema.nullable(),
  canManage: z.boolean(),
});

export type ProjectSummary = z.infer<typeof projectSummarySchema>;
