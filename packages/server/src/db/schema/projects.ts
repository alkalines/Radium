import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { sealedNameCheck, sealedNameColumns, workspaces } from "./workspaces";

/**
 * Folder-like grouping of chats inside a workspace (`src/projects/`). Any member creates them; the
 * creator and the workspace owner manage them. A Project never changes chat visibility.
 *
 * - `user_id` is the creator. Deleting that account keeps the Project (it holds other people's
 *   chats); the workspace owner still manages it.
 * - Chats reference Projects with `ON DELETE SET NULL` (T6.1), so deleting a Project detaches its
 *   chats in the same statement.
 * - Worker folders and the default Worker arrive with Workers (T8.1) as a `project_folders` table
 *   with foreign keys to both sides.
 */
export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    ...sealedNameColumns(),
    /** Tile color name; unknown names resolve to the default on the client. */
    color: text("color"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("projects_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
    index("projects_user_id_idx").on(table.userId),
    sealedNameCheck("projects_sealed_name_check", table),
  ],
);

export type ProjectRow = typeof projects.$inferSelect;
