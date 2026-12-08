import { TRPCError } from "@trpc/server";
import {
  notificationCategory,
  notificationCategorySchema,
  notificationGenericBody,
  notificationKindSchema,
  notificationPath,
  notificationPreferencesSchema,
  notificationTitle,
  resolveNotificationPreferences,
} from "contracts/notifications/contract";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import { newId } from "platform/db/id";
import { notifications, pushSubscriptions } from "../db/schema/notifications";
import { userPreferences } from "platform/db/schema/preferences";
import { invalidate } from "platform/live/invalidations";
import { router } from "platform/trpc/init";
import { sessionProcedure } from "platform/trpc/procedures";
import { notificationPreferencesKey, pushDevicesKey, recentNotificationsKey } from "./keys";
import {
  isAllowedPushEndpoint,
  MAX_ENDPOINT_LENGTH,
  MAX_KEY_LENGTH,
  MAX_LABEL_LENGTH,
  MAX_SUBSCRIPTIONS_PER_USER,
  webPushConfig,
} from "./push";

/** Notifications each open Tab watches. Tabs only act on rows that appear after they loaded. */
const RECENT_LIMIT = 20;

/**
 * A Tab that reconnects after a long sleep must not ring for old news; it still shows the toast.
 * Longer than `BROWSER_CLAIM_GRACE_MS`, so a slow Tab can still claim before the fallback runs.
 */
const CLAIM_WINDOW = sql`interval '5 minutes'`;

const notificationViewSchema = z.object({
  id: z.string(),
  kind: notificationKindSchema,
  category: notificationCategorySchema,
  userId: z.string(),
  /** The content sealed to the recipient's identity; generic title and body stand in until opened. */
  sealed: z.object({ keyId: z.string(), box: z.string() }).optional(),
  title: z.string(),
  body: z.string(),
  /** App-relative path the notification opens. */
  path: z.string(),
  workspace: z.string().optional(),
  chat: z.string().optional(),
  /** Epoch ms. */
  createdAt: z.number(),
  /** Some Tab already claimed it (played the sound, showed the system notification). */
  claimed: z.boolean(),
  /** It went to the user's devices because no Tab claimed it in time. */
  pushed: z.boolean(),
});

const deviceSchema = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.number(),
  lastDeliveredAt: z.number().optional(),
  /** The asking browser's own subscription. */
  current: z.boolean(),
});

/**
 * The caller's notifications, preferences and Web Push devices (docs/deprecated/Notifications.md). Every
 * procedure is the caller's own: rows and devices of other users are never readable or claimable.
 */
export const notificationsRouter = router({
  /** The caller's 20 newest notifications, newest first. */
  recent: sessionProcedure.output(z.array(notificationViewSchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, ctx.identity.id))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(RECENT_LIMIT);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      category: notificationCategory(row.kind),
      userId: row.userId,
      ...(row.sealedKeyId && row.sealedBox
        ? { sealed: { keyId: row.sealedKeyId, box: toBase64Url(new Uint8Array(row.sealedBox)) } }
        : {}),
      // Fixed text: the sealed content is the only place with specifics.
      title: notificationTitle(row.kind),
      body: notificationGenericBody({ chat: row.chatId }),
      path: notificationPath({ chat: row.chatId, kind: row.kind }),
      ...(row.workspaceId ? { workspace: row.workspaceId } : {}),
      ...(row.chatId ? { chat: row.chatId } : {}),
      createdAt: row.createdAt.getTime(),
      claimed: row.seenAt !== null,
      pushed: row.pushedAt !== null,
    }));
  }),

  /**
   * Claims a notification for the calling Tab. Exactly one caller gets `true`, and only while the
   * notification is fresh and was neither claimed nor pushed; that Tab plays the sound and shows
   * the system notification. Claiming stops the push fallback.
   */
  claim: sessionProcedure
    .input(z.object({ notification: z.string().min(1).max(64) }))
    .output(z.boolean())
    .mutation(async ({ ctx, input }) => {
      const claimed = await ctx.db
        .update(notifications)
        .set({ seenAt: sql`now()` })
        .where(
          and(
            eq(notifications.id, input.notification),
            eq(notifications.userId, ctx.identity.id),
            isNull(notifications.seenAt),
            isNull(notifications.pushedAt),
            sql`${notifications.createdAt} > now() - ${CLAIM_WINDOW}`,
          ),
        )
        .returning({ id: notifications.id });
      if (claimed.length === 0) return false;

      // Other Tabs now see the row as claimed and stay silent.
      await invalidate(ctx.kv, [ctx.identity.id], [recentNotificationsKey]);
      return true;
    }),

  /** The caller's notification preferences with defaults filled in. */
  preferences: sessionProcedure.output(notificationPreferencesSchema).query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({ notifications: userPreferences.notifications })
      .from(userPreferences)
      .where(eq(userPreferences.userId, ctx.identity.id));
    return resolveNotificationPreferences(row?.notifications);
  }),

  /**
   * Switches one category on or off, or silences it. Account-level, so it applies on every device;
   * turning a category off stops new notifications of it on every channel.
   */
  setPreference: sessionProcedure
    .input(
      z.object({ category: notificationCategorySchema, enabled: z.boolean(), sound: z.boolean() }),
    )
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      const change = JSON.stringify({
        [input.category]: { enabled: input.enabled, sound: input.sound },
      });
      // One statement merges the category, so concurrent changes of different categories from two
      // Tabs never drop each other. Cast through `text`: Bun SQL would send a bare `::jsonb`
      // parameter as a jsonb string scalar.
      await ctx.db
        .insert(userPreferences)
        .values({ userId: ctx.identity.id, notifications: JSON.parse(change) })
        .onConflictDoUpdate({
          target: userPreferences.userId,
          set: {
            notifications: sql`coalesce(${userPreferences.notifications}, '{}'::jsonb) || ${change}::text::jsonb`,
          },
        });
      await invalidate(ctx.kv, [ctx.identity.id], [notificationPreferencesKey]);
      return null;
    }),

  /** The VAPID public key browsers subscribe with; `null` while Web Push is not configured. */
  pushConfig: sessionProcedure
    .output(z.object({ publicKey: z.string().nullable() }))
    .query(({ ctx }) => ({ publicKey: webPushConfig(ctx.env)?.publicKey ?? null })),

  /**
   * The caller's subscribed browsers, newest first, without endpoints or keys. `endpoint` is the
   * asking browser's own subscription, so its row can be marked as this device.
   */
  devices: sessionProcedure
    .input(z.object({ endpoint: z.string().max(MAX_ENDPOINT_LENGTH).optional() }).default({}))
    .output(z.array(deviceSchema))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, ctx.identity.id))
        .orderBy(desc(pushSubscriptions.createdAt), desc(pushSubscriptions.id))
        .limit(MAX_SUBSCRIPTIONS_PER_USER);
      return rows.map((row) => ({
        id: row.id,
        label: row.label,
        createdAt: row.createdAt.getTime(),
        ...(row.lastDeliveredAt ? { lastDeliveredAt: row.lastDeliveredAt.getTime() } : {}),
        current: input.endpoint !== undefined && row.endpoint === input.endpoint,
      }));
    }),

  /**
   * Registers this browser's push subscription for the caller. Idempotent per endpoint; an endpoint
   * registered by another user moves to the caller, because a browser profile receives pushes for
   * whoever signed in last. Returns the subscription id so the client can name "this device".
   */
  subscribe: sessionProcedure
    .input(
      z.object({
        endpoint: z.string().max(MAX_ENDPOINT_LENGTH),
        p256dh: z.string().min(1).max(MAX_KEY_LENGTH),
        auth: z.string().min(1).max(MAX_KEY_LENGTH),
        label: z.string(),
      }),
    )
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (!isAllowedPushEndpoint(input.endpoint)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This browser's push service is not supported.",
        });
      }
      const userId = ctx.identity.id;
      const fields = {
        p256dh: input.p256dh,
        auth: input.auth,
        label: input.label.trim().slice(0, MAX_LABEL_LENGTH) || "Browser",
      };

      const { id, previousOwner } = await ctx.db.transaction(async (tx) => {
        // Serializes this user's subscriptions, so the device cap cannot be raced past.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`push:${userId}`}, 0))`,
        );
        const [existing] = await tx
          .select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId })
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.endpoint, input.endpoint));

        if (existing?.userId !== userId) {
          const owned = await tx
            .select({ id: pushSubscriptions.id })
            .from(pushSubscriptions)
            .where(eq(pushSubscriptions.userId, userId))
            .limit(MAX_SUBSCRIPTIONS_PER_USER);
          if (owned.length >= MAX_SUBSCRIPTIONS_PER_USER) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "Too many devices. Remove one in Settings > Notifications first.",
            });
          }
        }

        const [saved] = await tx
          .insert(pushSubscriptions)
          .values({ id: newId(), userId, endpoint: input.endpoint, ...fields })
          .onConflictDoUpdate({
            target: pushSubscriptions.endpoint,
            set: { userId, ...fields },
          })
          .returning({ id: pushSubscriptions.id });
        return { id: saved!.id, previousOwner: existing?.userId };
      });

      await invalidate(
        ctx.kv,
        previousOwner && previousOwner !== userId ? [userId, previousOwner] : [userId],
        [pushDevicesKey],
      );
      return { id };
    }),

  /** Removes one of the caller's devices, by id (from `devices`) or by this browser's endpoint. */
  unsubscribe: sessionProcedure
    .input(
      z
        .object({
          device: z.string().min(1).max(64).optional(),
          endpoint: z.string().max(MAX_ENDPOINT_LENGTH).optional(),
        })
        .refine((value) => value.device !== undefined || value.endpoint !== undefined),
    )
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      const target =
        input.device !== undefined
          ? eq(pushSubscriptions.id, input.device)
          : eq(pushSubscriptions.endpoint, input.endpoint!);
      // Another user's row matches nothing: rows are only ever removed by their owner.
      await ctx.db
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.userId, ctx.identity.id), target));
      await invalidate(ctx.kv, [ctx.identity.id], [pushDevicesKey]);
      return null;
    }),
});
