import { z } from "zod";

import { workerDirectorySchema, workerIdSchema } from "../worker/chat-tools";
import { sealedNameSchema } from "../workspaces/names";

/** Projects per workspace. */
export const MAX_PROJECTS_PER_WORKSPACE = 200;

/** Worker folders per Project; one per Worker. */
export const MAX_PROJECT_FOLDERS = 20;

/** One Worker's absolute working directory for chats in a Project; owner-set. */
export const projectFolderSchema = z.object({
  workerId: workerIdSchema,
  directory: workerDirectorySchema,
});

export type ProjectFolder = z.infer<typeof projectFolderSchema>;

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
  /** Worker folders (owner-set); chats of the Project work there on each Worker. */
  folders: z.array(projectFolderSchema),
  /** The Worker new chats of the Project preselect; one of `folders`. */
  defaultWorkerId: z.string().nullable(),
});

export type ProjectSummary = z.infer<typeof projectSummarySchema>;
