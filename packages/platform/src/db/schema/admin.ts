import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";

/** How an admin grant or audit event was recorded: the `admin.*` procedures or the operator CLI. */
export const adminAuditSources = ["procedure", "cli"] as const;
export type AdminAuditSource = (typeof adminAuditSources)[number];

/**
 * Bounded audit metadata: ids and counts only — never emails, secrets, content, or error text.
 * The admin procedures are the only writers, and they keep values to this primitive shape.
 */
export type AdminAuditMetadata = Record<string, string | number | boolean | null>;

/**
 * Instance-admin grants (`packages/server/src/admin/`): one row per admin user, checked per
 * request by the admin procedure factory. Deliberately outside Better Auth — no role column on
 * the generated `user` table, nothing in session serialization — so revocation is a row delete
 * that takes effect on the next call. `granted_by_id` is null only for the bootstrap CLI grant;
 * deleting the granter's account unlinks rather than erases the grant history `created_at`.
 */
export const instanceAdmins = pgTable("instance_admins", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  grantedById: text("granted_by_id").references(() => user.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/**
 * Append-only audit record for every admin mutation, written in the same transaction as the
 * action it records (the procedures are the only writers; there is no update or delete path).
 * `actor_id` is null for operator-CLI actions and follows the `log_events` precedent
 * (`ON DELETE SET NULL`): deleting an account unlinks it from the person without erasing the
 * operational record. `target_id` is plain text, not a foreign key, for the same reason —
 * targets can be deleted while their history stays. Rows are never pruned: volume is one row
 * per human admin action, not per request.
 */
export const adminAuditEvents = pgTable(
  "admin_audit_events",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    metadata: jsonb("metadata").$type<AdminAuditMetadata>(),
    source: text("source", { enum: adminAuditSources }).notNull().default("procedure"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [index("admin_audit_events_created_at_idx").on(table.createdAt)],
);

export type InstanceAdminRow = typeof instanceAdmins.$inferSelect;
export type AdminAuditEventRow = typeof adminAuditEvents.$inferSelect;
