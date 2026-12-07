import { NOTIFICATION_KINDS, type NotificationKind } from "contracts/notifications/contract";
import { sql } from "drizzle-orm";
import { bytea, check, index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "platform/db/schema/auth";
import { chats } from "platform/db/schema/chats";
import { workspaces } from "platform/db/schema/workspaces";

/*
 * Notifications (`packages/observability/src/notifications/`, docs/deprecated/Notifications.md): one row per notification for one
 * user, kept 7 days, and the user's Web Push subscriptions.
 */

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * One notification for one user: a Chatroom or ACP turn outcome for the user who sent it, or a
 * limit event for the workspace owner. Title and body exist only sealed to the recipient's
 * identity key (`sealed_key_id`/`sealed_box`, both or neither; neither when the user had no active
 * identity); clients show generic text otherwise. Open Tabs claim it (`seen_at`); one nobody
 * claimed in time falls back to Web Push (`pushed_at`). Notifications of a deleted chat go with it.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").$type<NotificationKind>().notNull(),
    chatId: text("chat_id").references(() => chats.id, { onDelete: "cascade" }),
    sealedKeyId: text("sealed_key_id"),
    sealedBox: bytea("sealed_box"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /** Set by the first open Tab that claimed it; the push fallback is skipped once set. */
    seenAt: timestamptz("seen_at"),
    /** Set when the fallback sent it to the user's devices because no Tab claimed it in time. */
    pushedAt: timestamptz("pushed_at"),
    /** Subscriptions the push went to, and how many push services accepted it. */
    pushDevices: integer("push_devices"),
    pushDelivered: integer("push_delivered"),
  },
  (table) => [
    index("notifications_user_id_created_at_idx").on(table.userId, table.createdAt.desc()),
    index("notifications_created_at_idx").on(table.createdAt),
    index("notifications_chat_id_idx")
      .on(table.chatId)
      .where(sql`${table.chatId} is not null`),
    index("notifications_workspace_id_idx")
      .on(table.workspaceId)
      .where(sql`${table.workspaceId} is not null`),
    check(
      "notifications_kind_check",
      sql.raw(`kind in (${NOTIFICATION_KINDS.map((kind) => `'${kind}'`).join(", ")})`),
    ),
    check(
      "notifications_sealed_check",
      sql`(${table.sealedKeyId} is null) = (${table.sealedBox} is null)`,
    ),
  ],
);

export type NotificationRow = typeof notifications.$inferSelect;

/**
 * Web Push subscriptions (one per browser profile), registered from Settings → Notifications.
 * Only endpoints of known push services are accepted (`packages/observability/src/notifications/push.ts`). An endpoint
 * moves to whoever subscribed last on that browser profile.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique("push_subscriptions_endpoint_key"),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** Browser and OS reported by the client, for the device list. */
    label: text("label").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastDeliveredAt: timestamptz("last_delivered_at"),
  },
  (table) => [
    index("push_subscriptions_user_id_created_at_idx").on(table.userId, table.createdAt.desc()),
  ],
);

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
