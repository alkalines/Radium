import { z } from "zod";

import { limitEventKindSchema } from "../limits/meters";

/*
 * Notification contract shared by the server producers (Chatroom and ACP turn ends, limit events),
 * the delivery channels (open browser tabs, Web Push) and the web client (docs/deprecated/Notifications.md).
 */

/** How a Chatroom or ACP turn ended, from the requesting user's point of view. */
export const SESSION_NOTIFICATION_KINDS = [
  "session_finished",
  "session_approval",
  "session_question",
  "session_failed",
] as const;
export const sessionNotificationKindSchema = z.enum(SESSION_NOTIFICATION_KINDS);
export type SessionNotificationKind = z.infer<typeof sessionNotificationKindSchema>;

/** Every notification kind: session outcomes plus every limit event kind. */
export const notificationKindSchema = z.union([
  sessionNotificationKindSchema,
  limitEventKindSchema,
]);
export type NotificationKind = z.infer<typeof notificationKindSchema>;
export const NOTIFICATION_KINDS = [
  ...SESSION_NOTIFICATION_KINDS,
  ...limitEventKindSchema.options,
] as const satisfies readonly NotificationKind[];

/**
 * User-facing groups that preferences switch on and off. `attention` covers a run that stopped to
 * wait for the user (tool approval, question).
 */
export const NOTIFICATION_CATEGORIES = ["finished", "attention", "failed", "limits"] as const;
export const notificationCategorySchema = z.enum(NOTIFICATION_CATEGORIES);
export type NotificationCategory = z.infer<typeof notificationCategorySchema>;

export const categoryPreferenceSchema = z.object({
  /** Create notifications of this category at all (every channel). */
  enabled: z.boolean(),
  /** Play the category's sound in the open tab that receives it. */
  sound: z.boolean(),
});
export type CategoryPreference = z.infer<typeof categoryPreferenceSchema>;

/** Stored per user in `user_preferences.notifications`; absent categories use the defaults. */
export const storedNotificationPreferencesSchema = z.object({
  finished: categoryPreferenceSchema.optional(),
  attention: categoryPreferenceSchema.optional(),
  failed: categoryPreferenceSchema.optional(),
  limits: categoryPreferenceSchema.optional(),
});
export type StoredNotificationPreferences = z.infer<typeof storedNotificationPreferencesSchema>;

export const notificationPreferencesSchema = z.object({
  finished: categoryPreferenceSchema,
  attention: categoryPreferenceSchema,
  failed: categoryPreferenceSchema,
  limits: categoryPreferenceSchema,
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;

// Session outcomes need the user to come back, so they sound by default; limit events are owner
// housekeeping and only show.
const DEFAULT_PREFERENCES: NotificationPreferences = {
  finished: { enabled: true, sound: true },
  attention: { enabled: true, sound: true },
  failed: { enabled: true, sound: true },
  limits: { enabled: true, sound: false },
};

export function resolveNotificationPreferences(
  stored: StoredNotificationPreferences | null | undefined,
): NotificationPreferences {
  return {
    finished: stored?.finished ?? DEFAULT_PREFERENCES.finished,
    attention: stored?.attention ?? DEFAULT_PREFERENCES.attention,
    failed: stored?.failed ?? DEFAULT_PREFERENCES.failed,
    limits: stored?.limits ?? DEFAULT_PREFERENCES.limits,
  };
}

export function notificationCategory(kind: NotificationKind): NotificationCategory {
  switch (kind) {
    case "session_finished":
      return "finished";
    case "session_approval":
    case "session_question":
      return "attention";
    case "session_failed":
      return "failed";
    default:
      return "limits";
  }
}

/** Short headline for a notification; the sealed body carries the specifics. */
export function notificationTitle(kind: NotificationKind): string {
  switch (kind) {
    case "session_finished":
      return "Session finished";
    case "session_approval":
      return "Approval needed";
    case "session_question":
      return "Question waiting";
    case "session_failed":
      return "Session failed";
    case "limit_low":
      return "Usage limit low";
    case "limit_critical":
      return "Usage limit almost reached";
    case "limit_exhausted":
      return "Usage limit reached";
    case "limit_reset":
      return "Usage limit reset";
    case "credential_expired":
      return "Credential rejected";
    case "credential_restored":
      return "Credential restored";
    case "poll_failed":
      return "Usage check failed";
  }
}

/** Generic body shown while the sealed content is unavailable (locked keys, no identity). */
export function notificationGenericBody(notification: { chat?: string | null }): string {
  return notification.chat ? "Session" : "Workspace";
}

/**
 * Authenticates a sealed notification to its recipient, workspace and row. Byte-identical to the
 * Convex AAD (invariant 1): `record` is the notification id.
 */
export function notificationAad(userId: string, workspace: string | null | undefined, id: string) {
  return {
    table: "notifications",
    workspace: workspace ?? "",
    parent: userId,
    record: id,
    field: "content",
  };
}

/**
 * App-relative path a notification opens: its session, or Gateway > Limits for limit events. The
 * client switches to the notification's workspace before opening a workspace page.
 */
export function notificationPath(notification: { chat?: string | null }): string {
  return notification.chat ? `/chat/${notification.chat}` : "/gateway/limits";
}

/** Sealed body of a limit notification: credential, provider and meter, each bounded. */
export function limitNotificationBody(parts: {
  credential: string;
  provider: string;
  meter?: string;
}): string {
  const meter = parts.meter ? ` · ${parts.meter.slice(0, 80)}` : "";
  return `${parts.credential.slice(0, 80)} · ${parts.provider.slice(0, 80)}${meter}`;
}
