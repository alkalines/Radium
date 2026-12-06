import type { StoredNotificationPreferences } from "contracts/notifications/contract";
import { sql } from "drizzle-orm";
import { jsonb, pgTable, text } from "drizzle-orm/pg-core";

import { user } from "./auth";

/**
 * Per-user (not per-workspace) interface preferences (`src/preferences/`), at most one row per
 * user, created on the first change: pinned/hidden models and notification categories
 * (`packages/observability/src/notifications/`; `null` or absent categories use the defaults).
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
  notifications: jsonb("notifications").$type<StoredNotificationPreferences>(),
});
