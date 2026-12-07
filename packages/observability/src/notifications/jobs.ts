import { z } from "zod";

import { defineJobType } from "platform/jobs/registry";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { recentNotificationsKey } from "./keys";
import { pushNotification, sendWebPush, type WebPushConfig } from "./push";

/**
 * Fallback of one notification nobody claimed: enqueued with the notification, 10 seconds after
 * it, and sent to the user's devices (`pushNotification`).
 */
export const PUSH_NOTIFICATION_JOB = "notifications:push";
/**
 * Tells a user's open Tabs about notifications created inside transactions that cannot announce
 * after their commit (`recordLimitEvent`): enqueued with the row, it runs once the row is visible.
 */
export const ANNOUNCE_NOTIFICATIONS_JOB = "notifications:announce";

/** Payload of {@link PUSH_NOTIFICATION_JOB}: the notification row to push. */
export const pushNotificationPayloadSchema = z.object({ notification: z.string() });

/** Payload of {@link ANNOUNCE_NOTIFICATIONS_JOB}: the user whose Tabs refetch. */
export const announceNotificationsPayloadSchema = z.object({ userId: z.string() });

// Producer-side registration: `notify` enqueues these types in its transaction, so the schema
// must exist wherever the producer module is imported; the host completes it with the handler.
defineJobType(PUSH_NOTIFICATION_JOB, pushNotificationPayloadSchema);
defineJobType(ANNOUNCE_NOTIFICATIONS_JOB, announceNotificationsPayloadSchema);

/**
 * The `notifications:push` handler, bound by the host to its process database and Web Push
 * configuration (the registration lives in the host's `jobs/handlers.ts`).
 */
export function createPushNotificationHandler(
  getDeps: () => Promise<{ db: Database; config: WebPushConfig | null }>,
) {
  return async ({ notification }: z.output<typeof pushNotificationPayloadSchema>) => {
    const { db, config } = await getDeps();
    await pushNotification({ db, config, send: sendWebPush }, notification);
  };
}

/**
 * The `notifications:announce` handler, bound by the host to its process Valkey (the
 * registration lives in the host's `jobs/handlers.ts`).
 */
export function createAnnounceNotificationsHandler(getKv: () => Promise<Kv>) {
  return async ({ userId }: z.output<typeof announceNotificationsPayloadSchema>) => {
    await invalidate(await getKv(), [userId], [recentNotificationsKey]);
  };
}
