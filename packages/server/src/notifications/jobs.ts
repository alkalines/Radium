import { z } from "zod";

import { invalidate } from "platform/live/invalidations";
import { readEnv } from "platform/env";
import { defineJob } from "platform/jobs/registry";
import { getPorts } from "platform/ports";
import { recentNotificationsKey } from "./keys";
import { pushNotification, sendWebPush, webPushConfig } from "./push";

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

defineJob(PUSH_NOTIFICATION_JOB, z.object({ notification: z.string() }), async (payload) => {
  const { db } = await getPorts();
  await pushNotification(
    { db, config: webPushConfig(readEnv()), send: sendWebPush },
    payload.notification,
  );
});

defineJob(ANNOUNCE_NOTIFICATIONS_JOB, z.object({ userId: z.string() }), async (payload) => {
  const { kv } = await getPorts();
  await invalidate(kv, [payload.userId], [recentNotificationsKey]);
});
