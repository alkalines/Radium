import {
  notificationCategory,
  notificationPath,
  notificationTitle,
} from "contracts/notifications/contract";
import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { sendNotification, WebPushError } from "web-push";

import type { ServerEnv } from "platform/env";
import {
  notifications,
  type PushSubscriptionRow,
  pushSubscriptions,
} from "../db/schema/notifications";
import type { Database } from "platform/ports/types";

/*
 * Web Push (docs/deprecated/Notifications.md "Desktop push"): the VAPID configuration, the push-service
 * allowlist and the fan-out of one unclaimed notification to the user's subscribed browsers.
 */

export const MAX_SUBSCRIPTIONS_PER_USER = 20;
export const MAX_ENDPOINT_LENGTH = 2048;
export const MAX_KEY_LENGTH = 256;
export const MAX_LABEL_LENGTH = 120;

/** Socket timeout for one push service request, so a stalled endpoint fails instead of hanging. */
const PUSH_REQUEST_TIMEOUT_MS = 10_000;

// The server POSTs to subscription endpoints, so a browser-supplied URL must not be able to point
// it at internal hosts. These are the push services of Chromium browsers (FCM), Firefox (Mozilla
// autopush), Edge (WNS), and Safari (APNs web push).
const PUSH_SERVICE_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "notify.windows.com",
  "push.apple.com",
];

/** Whether `endpoint` is an HTTPS URL on a known browser push service. */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  if (endpoint.length > MAX_ENDPOINT_LENGTH) return false;

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return false;

  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

export type WebPushConfig = { publicKey: string; privateKey: string; subject: string };

/**
 * The VAPID keys and contact from the environment; `null` disables Web Push (the environment
 * schema guarantees both keys or neither). The subject defaults to `SITE_URL`; push services
 * require a `mailto:` or `https:` contact.
 */
export function webPushConfig(
  env: Pick<
    ServerEnv,
    "WEB_PUSH_VAPID_PUBLIC_KEY" | "WEB_PUSH_VAPID_PRIVATE_KEY" | "WEB_PUSH_SUBJECT" | "SITE_URL"
  >,
): WebPushConfig | null {
  const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY;
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: env.WEB_PUSH_SUBJECT ?? env.SITE_URL };
}

/** One request to a push service: the result is `status` when the service refused it. */
export type PushOutcome = { ok: true } | { ok: false; status: number | null };

export type PushSender = (
  target: Pick<PushSubscriptionRow, "endpoint" | "p256dh" | "auth">,
  payload: string,
  options: { ttlSeconds: number; urgency: "normal" | "high"; config: WebPushConfig },
) => Promise<PushOutcome>;

/** Sends through the `web-push` library, which encrypts the payload (RFC 8291) and signs VAPID. */
export const sendWebPush: PushSender = async (target, payload, options) => {
  try {
    await sendNotification(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      payload,
      {
        vapidDetails: options.config,
        TTL: options.ttlSeconds,
        urgency: options.urgency,
        timeout: PUSH_REQUEST_TIMEOUT_MS,
      },
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, status: error instanceof WebPushError ? error.statusCode : null };
  }
};

/**
 * Runs `BROWSER_CLAIM_GRACE_MS` after a notification was created. Sends it to the user's devices
 * unless an open Tab claimed it (an alert already rang) or it was already pushed, so nothing rings
 * twice.
 *
 * Claim-or-push: one conditional update marks the row pushed, only while it is unclaimed and
 * unpushed and the user has a device, and the winner pushes. A retried or overlapping run (the
 * jobs outbox may repeat a handler) updates nothing and sends nothing; a push that failed after
 * the mark is dropped, never repeated. Failures other than a gone subscription (404/410: the
 * browser unsubscribed or cleared site data, so the subscription is deleted) are logged.
 *
 * @returns how many push services accepted it, or `null` when nothing was sent.
 */
export async function pushNotification(
  deps: { db: Database; config: WebPushConfig | null; send: PushSender },
  notificationId: string,
): Promise<number | null> {
  const { db, config, send } = deps;
  if (!config) return null;

  const [row] = await db
    .update(notifications)
    .set({ pushedAt: sql`now()`, pushDevices: 0, pushDelivered: 0 })
    .where(
      and(
        eq(notifications.id, notificationId),
        isNull(notifications.seenAt),
        isNull(notifications.pushedAt),
        exists(
          db
            .select({ one: sql`1` })
            .from(pushSubscriptions)
            .where(eq(pushSubscriptions.userId, notifications.userId)),
        ),
      ),
    )
    .returning();
  if (!row) return null;

  const subscriptions = await db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, row.userId))
    .limit(MAX_SUBSCRIPTIONS_PER_USER);

  // The same fields the service worker reads (`apps/web/src/notifications-sw.ts`): routing
  // metadata and the sealed box, never title or body plaintext.
  const payload = JSON.stringify({
    id: row.id,
    kind: row.kind,
    category: notificationCategory(row.kind),
    userId: row.userId,
    ...(row.sealedKeyId && row.sealedBox
      ? { sealed: { keyId: row.sealedKeyId, box: toBase64Url(new Uint8Array(row.sealedBox)) } }
      : {}),
    title: notificationTitle(row.kind),
    body: row.chatId ? "Session" : "Workspace",
    path: notificationPath({ chat: row.chatId, kind: row.kind }),
    ...(row.workspaceId ? { workspace: row.workspaceId } : {}),
  });
  const limits = notificationCategory(row.kind) === "limits";
  const options = {
    // Session outcomes are stale within the hour; limit events stay useful for half a day.
    ttlSeconds: limits ? 12 * 60 * 60 : 60 * 60,
    urgency: limits ? ("normal" as const) : ("high" as const),
    config,
  };

  const delivered: string[] = [];
  const gone: string[] = [];
  await Promise.all(
    subscriptions.map(async (subscription) => {
      const outcome = await send(subscription, payload, options);
      if (outcome.ok) delivered.push(subscription.id);
      else if (outcome.status === 404 || outcome.status === 410) gone.push(subscription.id);
      else console.warn("[notifications] web push failed", { status: outcome.status });
    }),
  );

  await db.transaction(async (tx) => {
    if (delivered.length > 0) {
      await tx
        .update(pushSubscriptions)
        .set({ lastDeliveredAt: sql`now()` })
        .where(inArray(pushSubscriptions.id, delivered));
    }
    if (gone.length > 0) {
      await tx.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, gone));
    }
    await tx
      .update(notifications)
      .set({ pushDevices: subscriptions.length, pushDelivered: delivered.length })
      .where(eq(notifications.id, row.id));
  });
  return delivered.length;
}
