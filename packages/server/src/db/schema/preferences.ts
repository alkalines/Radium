import { sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";

import { user } from "./auth";

/**
 * Per-user (not per-workspace) interface preferences (`src/preferences/`), at most one row per
 * user, created on the first change. Notification preferences join this row with T10.4.
 */
export const userPreferences = pgTable("user_preferences", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  pinnedModels: text("pinned_models")
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  hiddenModels: text("hidden_models")
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
});
