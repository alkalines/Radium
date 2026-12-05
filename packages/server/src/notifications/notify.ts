import {
  type NotificationKind,
  notificationCategory,
  notificationTitle,
  resolveNotificationPreferences,
} from "contracts/notifications/contract";
import { eq } from "drizzle-orm";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { notifications } from "platform/db/schema/notifications";
import { userPreferences } from "platform/db/schema/preferences";
import { enqueue, type Transaction } from "platform/jobs/enqueue";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { ANNOUNCE_NOTIFICATIONS_JOB, PUSH_NOTIFICATION_JOB } from "./jobs";
import { recentNotificationsKey } from "./keys";
import { sealNotificationContent } from "./sealing";

/**
 * How long open Tabs have to claim a notification before it falls back to Web Push. Tabs see it
 * through the invalidation feed within about a second; the margin covers a busy client.
 */
export const BROWSER_CLAIM_GRACE_MS = 10_000;

export type NotificationInput = {
  userId: string;
  workspaceId?: string | null;
  kind: NotificationKind;
  /** The Session a notification opens; its deletion deletes the notification. */
  chatId?: string | null;
  /**
   * Sealed body (at most 160 characters): `limitNotificationBody` for limit events. Session
   * notifications omit it ("Session": chat titles are sealed to the chat key, which the server
   * cannot open).
   */
  body?: string;
  /**
   * Producers without a post-commit point (`recordLimitEvent` runs inside its callers'
   * transactions) ask for the Tabs to be told by a job instead of {@link announceNotification}.
   */
  announceByJob?: boolean;
};

export type Notified = { id: string; userId: string };

/**
 * Create one notification and start its delivery. This is the single entry point for every
 * producer, so the channel order lives in one place:
 *
 * 1. **Open Tab.** Every open Tab of the user sees the row through `notifications.recent` and
 *    shows a toast; the first to call `notifications.claim` plays the sound and, when the Tab is
 *    in the background, shows the system notification. A claim stops the fallback, so a device
 *    never rings twice for one notification.
 * 2. **Phone** (planned): the push fallback will try the user's Expo app before the desktop.
 * 3. **Desktop push:** the fallback job (`notifications:push`, enqueued here with the row, so it
 *    exists if and only if the row does) Web-Pushes the user's subscribed browsers, which show
 *    the system notification through the service worker even with every Tab closed.
 *
 * The content is sealed to the recipient's active identity before the insert (the id is
 * generated first, because the AAD binds it), so no plaintext reaches the database or the job
 * payload. Runs in the caller's transaction; after it commits, call {@link announceNotification}
 * (or pass `announceByJob`).
 *
 * @returns `null` without writing when the user switched the notification's category off.
 */
export async function notify(tx: Transaction, input: NotificationInput): Promise<Notified | null> {
  const [row] = await tx
    .select({ notifications: userPreferences.notifications })
    .from(userPreferences)
    .where(eq(userPreferences.userId, input.userId));
  const preferences = resolveNotificationPreferences(row?.notifications);
  if (!preferences[notificationCategory(input.kind)].enabled) return null;

  const id = newId();
  const workspaceId = input.workspaceId ?? null;
  const chatId = input.chatId ?? null;
  const sealed = await sealNotificationContent(tx, {
    userId: input.userId,
    workspaceId,
    id,
    title: notificationTitle(input.kind),
    body: input.body ?? (chatId ? "Session" : "Workspace"),
  });

  await tx.insert(notifications).values({
    id,
    userId: input.userId,
    workspaceId,
    kind: input.kind,
    chatId,
    ...(sealed ? { sealedKeyId: sealed.keyId, sealedBox: toBuffer(sealed.box) } : {}),
  });
  await enqueue(tx, {
    type: PUSH_NOTIFICATION_JOB,
    payload: { notification: id },
    runAt: new Date(Date.now() + BROWSER_CLAIM_GRACE_MS),
  });
  if (input.announceByJob) {
    await enqueue(tx, {
      type: ANNOUNCE_NOTIFICATIONS_JOB,
      payload: { userId: input.userId },
      dedupeKey: `${ANNOUNCE_NOTIFICATIONS_JOB}:${input.userId}`,
    });
  }
  return { id, userId: input.userId };
}

/**
 * {@link notify} for producers whose main write must never fail because of an alert. Runs in a
 * savepoint when `db` is the producer's transaction (a failed alert rolls back only itself, so
 * the surrounding transaction stays usable) and in its own transaction otherwise.
 */
export async function notifyBestEffort(
  db: Database,
  input: NotificationInput,
): Promise<Notified | null> {
  try {
    return await db.transaction((tx) => notify(tx, input));
  } catch (error) {
    console.error("[notifications] could not notify", error);
    return null;
  }
}

/** Tells the user's open Tabs to refetch `notifications.recent`. Call after the commit. */
export async function announceNotification(kv: Kv, notified: Notified | null): Promise<void> {
  if (!notified) return;
  await invalidate(kv, [notified.userId], [recentNotificationsKey]).catch((error: unknown) =>
    console.error("[notifications] could not announce", error),
  );
}
