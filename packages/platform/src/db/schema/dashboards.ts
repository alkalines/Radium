import { CHAT_SCOPES } from "contracts/chatroom/chat";
import { DASHBOARD_ACTIONS, POLICY_CHOICES } from "contracts/chatroom/dashboards";
import { CHAT_WRAP_RECIPIENTS } from "contracts/e2ee/chat-keys";
import { sql } from "drizzle-orm";
import {
  boolean,
  bytea,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";
import { chats } from "./chats";
import { workspaces } from "./workspaces";

/*
 * Dashboards (`packages/chatroom/src/dashboards/`): saved OpenUI programs with their own audience
 * and keys, independent of any chat. Titles and programs exist only as boxes in
 * `dashboard_revisions` that the server cannot open.
 */

/**
 * A saved dashboard. `scope` works like a chat's: `personal` (creator only, even the workspace
 * owner cannot see it), `shared` (creator plus `dashboard_members`), `workspace` (everyone in it).
 */
export const dashboards = pgTable(
  "dashboards",
  {
    /** Chosen by the creator's browser, so the first key epoch is already bound to it. */
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The creator. */
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: CHAT_SCOPES }).notNull(),
    /** The reply draft it was saved from; one dashboard per draft and person makes Save idempotent. */
    draftId: text("draft_id").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** No model may read, edit or ask for this dashboard. */
    agentsLocked: boolean("agents_locked").notNull().default(false),
    /** Client-chosen AAD parent of everything sealed for this dashboard. */
    e2eeId: text("e2ee_id").notNull(),
    /** Current `e2ee_dashboard_keys` epoch; epochs are contiguous from 1. */
    keyEpoch: integer("key_epoch").notNull(),
    /** A recipient lost access: the next writer must start a new key epoch first. */
    rekey: boolean("rekey").notNull().default(false),
    latestRevision: integer("latest_revision").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("dashboards_draft_id_user_id_key").on(table.draftId, table.userId),
    index("dashboards_workspace_id_updated_at_idx").on(
      table.workspaceId,
      table.updatedAt.desc(),
      table.id.desc(),
    ),
    index("dashboards_user_id_idx").on(table.userId),
    check("dashboards_scope_check", sql`${table.scope} in ('personal', 'shared', 'workspace')`),
    check("dashboards_key_epoch_check", sql`${table.keyEpoch} >= 1`),
    check("dashboards_latest_revision_check", sql`${table.latestRevision} >= 1`),
  ],
);

/** Picked people of a `shared` dashboard, never its creator. */
export const dashboardMembers = pgTable(
  "dashboard_members",
  {
    dashboardId: text("dashboard_id")
      .notNull()
      .references(() => dashboards.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The dashboard's workspace, so a member removal finds their rows without a join. */
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ name: "dashboard_members_pkey", columns: [table.dashboardId, table.userId] }),
    index("dashboard_members_workspace_id_user_id_idx").on(table.workspaceId, table.userId),
  ],
);

/**
 * A manager's answer about one chat's model and one dashboard, for that manager's own turns.
 * `reply_id` null means always; otherwise the answer covers only that reply. A new answer replaces
 * the old one, so rows of finished replies never pile up.
 */
export const dashboardChatPermissions = pgTable(
  "dashboard_chat_permissions",
  {
    dashboardId: text("dashboard_id")
      .notNull()
      .references(() => dashboards.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    allowed: boolean("allowed").notNull(),
    replyId: text("reply_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "dashboard_chat_permissions_pkey",
      columns: [table.dashboardId, table.chatId, table.userId],
    }),
    index("dashboard_chat_permissions_chat_id_user_id_idx").on(table.chatId, table.userId),
    index("dashboard_chat_permissions_user_id_idx").on(table.userId),
    // "Never in this chat" is not an answer: denying covers one reply.
    check(
      "dashboard_chat_permissions_deny_check",
      sql`${table.allowed} or ${table.replyId} is not null`,
    ),
  ],
);

/** What one person lets their browser answer for them in one workspace; no row means `ask`. */
export const permissionPolicies = pgTable(
  "permission_policies",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createDashboards: text("create_dashboards", { enum: POLICY_CHOICES }).notNull().default("ask"),
    editDashboards: text("edit_dashboards", { enum: POLICY_CHOICES }).notNull().default("ask"),
  },
  (table) => [
    primaryKey({ name: "permission_policies_pkey", columns: [table.workspaceId, table.userId] }),
    index("permission_policies_user_id_idx").on(table.userId),
    check(
      "permission_policies_choice_check",
      sql`${table.createDashboards} in ('ask', 'allow') and ${table.editDashboards} in ('ask', 'allow')`,
    ),
  ],
);

/**
 * Public half of one dashboard key epoch. Unlike a chat's, every epoch is signed and bound to the
 * audience it was made for. `signer_user_id` has no foreign key: it labels historical signatures.
 */
export const e2eeDashboardKeys = pgTable(
  "e2ee_dashboard_keys",
  {
    id: text("id").primaryKey(),
    dashboardId: text("dashboard_id")
      .notNull()
      .references(() => dashboards.id, { onDelete: "cascade" }),
    epoch: integer("epoch").notNull(),
    keyId: text("key_id").notNull(),
    suite: integer("suite").notNull(),
    publicKey: bytea("public_key").notNull(),
    signerUserId: text("signer_user_id").notNull(),
    signerKeyId: text("signer_key_id").notNull(),
    signature: bytea("signature").notNull(),
    bindingSignature: bytea("binding_signature").notNull(),
    bindingMembers: text("binding_members").array(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("e2ee_dashboard_keys_dashboard_id_epoch_key").on(table.dashboardId, table.epoch),
  ],
);

/** One dashboard epoch's seed sealed to a workspace member key epoch or to one identity. */
export const e2eeDashboardKeyWraps = pgTable(
  "e2ee_dashboard_key_wraps",
  {
    id: text("id").primaryKey(),
    dashboardId: text("dashboard_id").notNull(),
    /** The dashboard's workspace, so the owner's rewrap after a rotation pages its stale wraps. */
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    dashboardEpoch: integer("dashboard_epoch").notNull(),
    recipient: text("recipient", { enum: CHAT_WRAP_RECIPIENTS }).notNull(),
    /** Set for `identity` wraps. */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    /** Set for `workspace` wraps. */
    workspaceEpoch: integer("workspace_epoch"),
    recipientKeyId: text("recipient_key_id").notNull(),
    sealed: bytea("sealed").notNull(),
  },
  (table) => [
    foreignKey({
      name: "e2ee_dashboard_key_wraps_epoch_fk",
      columns: [table.dashboardId, table.dashboardEpoch],
      foreignColumns: [e2eeDashboardKeys.dashboardId, e2eeDashboardKeys.epoch],
    }).onDelete("cascade"),
    uniqueIndex("e2ee_dashboard_key_wraps_recipient_key").on(
      table.dashboardId,
      table.dashboardEpoch,
      table.recipientKeyId,
    ),
    index("e2ee_dashboard_key_wraps_workspace_epoch_idx")
      .on(table.workspaceId, table.workspaceEpoch)
      .where(sql`${table.recipient} = 'workspace'`),
    index("e2ee_dashboard_key_wraps_user_id_idx").on(table.userId),
    check(
      "e2ee_dashboard_key_wraps_recipient_check",
      sql`(${table.recipient} = 'identity' and ${table.userId} is not null and ${table.workspaceEpoch} is null) or (${table.recipient} = 'workspace' and ${table.userId} is null and ${table.workspaceEpoch} is not null)`,
    ),
  ],
);

/**
 * One whole program and title per change, and the dashboard's history: the action, person, time
 * and source chat are written with the content they describe, so an entry can neither be missing
 * nor describe a change that did not happen. A key rotation reseals the latest row in place.
 */
export const dashboardRevisions = pgTable(
  "dashboard_revisions",
  {
    dashboardId: text("dashboard_id")
      .notNull()
      .references(() => dashboards.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    /** The dashboard key epoch both boxes open with. */
    keyEpoch: integer("key_epoch").notNull(),
    /** The title alone, so lists open names without downloading programs. */
    sealedTitle: bytea("sealed_title").notNull(),
    sealedProgram: bytea("sealed_program").notNull(),
    action: text("action", { enum: DASHBOARD_ACTIONS }).notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    /** Deliberately not a foreign key: the history keeps the ID after the chat is deleted. */
    chatId: text("chat_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "dashboard_revisions_pkey",
      columns: [table.dashboardId, table.revision],
    }),
    foreignKey({
      name: "dashboard_revisions_epoch_fk",
      columns: [table.dashboardId, table.keyEpoch],
      foreignColumns: [e2eeDashboardKeys.dashboardId, e2eeDashboardKeys.epoch],
    }).onDelete("cascade"),
    index("dashboard_revisions_user_id_idx").on(table.userId),
    check(
      "dashboard_revisions_action_check",
      sql`${table.action} in ('create', 'edit', 'rename', 'restore')`,
    ),
  ],
);

export type DashboardRow = typeof dashboards.$inferSelect;
export type DashboardChatPermissionRow = typeof dashboardChatPermissions.$inferSelect;
export type DashboardRevisionRow = typeof dashboardRevisions.$inferSelect;
export type E2eeDashboardKeyRow = typeof e2eeDashboardKeys.$inferSelect;
export type E2eeDashboardKeyWrapRow = typeof e2eeDashboardKeyWraps.$inferSelect;
