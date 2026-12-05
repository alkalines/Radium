import { lt } from "drizzle-orm";

import { notifications } from "platform/db/schema/notifications";
import type { Database } from "platform/ports/types";

/** Notifications are kept seven days; the inbox only ever shows the newest few. */
export const NOTIFICATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Deletes notifications older than the retention in one statement; returns how many. */
export async function pruneNotifications(db: Database, now = Date.now()): Promise<number> {
  const deleted = await db
    .delete(notifications)
    .where(lt(notifications.createdAt, new Date(now - NOTIFICATION_RETENTION_MS)))
    .returning({ id: notifications.id });
  return deleted.length;
}
