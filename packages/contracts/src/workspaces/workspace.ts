import { z } from "zod";

import { sealedNameSchema } from "./names";

/** Hard caps that keep lists bounded: owned workspaces (archived included) and explicit members. */
export const MAX_OWNED_WORKSPACES = 100;
export const MAX_WORKSPACE_MEMBERS = 200;

/** How the caller reaches a workspace: implicit ownership or an explicit membership row. */
export const workspaceRoleSchema = z.enum(["owner", "member"]);

export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;

/** One workspace as listed to a user who can access it (or, archived, to its owner). */
export const workspaceSummarySchema = z.object({
  id: z.string(),
  /** Epoch milliseconds. */
  createdAt: z.number(),
  /** Tile color name; `null` or unknown names render the default. */
  color: z.string().nullable(),
  /** Sealed name and icon; `null` renders the default name and icon. */
  sealedName: sealedNameSchema.nullable(),
  /** Current workspace key epoch; `null` until the owner sets up workspace encryption. */
  keyEpoch: z.number().int().nullable(),
  role: workspaceRoleSchema,
});

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

/** One person with access, as the owner sees it: the owner first, then explicit members. */
export const workspaceMemberSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: workspaceRoleSchema,
});

export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;
