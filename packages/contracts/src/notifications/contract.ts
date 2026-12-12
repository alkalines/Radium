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

/** A Worker machine entered the critical load band (high CPU/GPU/memory/VRAM/disk). */
export const WORKER_LOAD_NOTIFICATION_KINDS = ["worker_high_load"] as const;
export const workerLoadNotificationKindSchema = z.enum(WORKER_LOAD_NOTIFICATION_KINDS);
export type WorkerLoadNotificationKind = z.infer<typeof workerLoadNotificationKindSchema>;

/** A local-AI lifecycle command (pull/load/install/…) reached a terminal outcome on a Worker. */
export const LOCAL_AI_NOTIFICATION_KINDS = [
  "local_ai_operation_finished",
  "local_ai_operation_failed",
] as const;
export const localAiNotificationKindSchema = z.enum(LOCAL_AI_NOTIFICATION_KINDS);
export type LocalAiNotificationKind = z.infer<typeof localAiNotificationKindSchema>;

/** Every notification kind: session outcomes, limit events, Worker load, and local-AI outcomes. */
export const notificationKindSchema = z.union([
  sessionNotificationKindSchema,
  limitEventKindSchema,
  workerLoadNotificationKindSchema,
  localAiNotificationKindSchema,
]);
export type NotificationKind = z.infer<typeof notificationKindSchema>;
export const NOTIFICATION_KINDS = [
  ...SESSION_NOTIFICATION_KINDS,
  ...limitEventKindSchema.options,
  ...WORKER_LOAD_NOTIFICATION_KINDS,
  ...LOCAL_AI_NOTIFICATION_KINDS,
] as const satisfies readonly NotificationKind[];

/**
 * User-facing groups that preferences switch on and off. `attention` covers a run that stopped to
 * wait for the user (tool approval, question).
 */
export const NOTIFICATION_CATEGORIES = [
  "finished",
  "attention",
  "failed",
  "limits",
  "workers",
] as const;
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
  workers: categoryPreferenceSchema.optional(),
});
export type StoredNotificationPreferences = z.infer<typeof storedNotificationPreferencesSchema>;

export const notificationPreferencesSchema = z.object({
  finished: categoryPreferenceSchema,
  attention: categoryPreferenceSchema,
  failed: categoryPreferenceSchema,
  limits: categoryPreferenceSchema,
  workers: categoryPreferenceSchema,
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;

// Session outcomes need the user to come back, so they sound by default; limit events and Worker
// load are owner housekeeping and only show.
const DEFAULT_PREFERENCES: NotificationPreferences = {
  finished: { enabled: true, sound: true },
  attention: { enabled: true, sound: true },
  failed: { enabled: true, sound: true },
  limits: { enabled: true, sound: false },
  workers: { enabled: true, sound: false },
};

export function resolveNotificationPreferences(
  stored: StoredNotificationPreferences | null | undefined,
): NotificationPreferences {
  return {
    finished: stored?.finished ?? DEFAULT_PREFERENCES.finished,
    attention: stored?.attention ?? DEFAULT_PREFERENCES.attention,
    failed: stored?.failed ?? DEFAULT_PREFERENCES.failed,
    limits: stored?.limits ?? DEFAULT_PREFERENCES.limits,
    workers: stored?.workers ?? DEFAULT_PREFERENCES.workers,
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
    case "worker_high_load":
    case "local_ai_operation_finished":
    case "local_ai_operation_failed":
      return "workers";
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
    case "worker_high_load":
      return "Worker under heavy load";
    case "local_ai_operation_finished":
      return "Local model operation finished";
    case "local_ai_operation_failed":
      return "Local model operation failed";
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
 * App-relative path a notification opens: its session, the Workers settings for Worker load, or
 * Gateway > Limits for limit events. The client switches to the notification's workspace before
 * opening a workspace page.
 */
export function notificationPath(notification: {
  chat?: string | null;
  kind?: NotificationKind;
}): string {
  if (notification.chat) return `/chat/${notification.chat}`;
  if (notification.kind === "worker_high_load") return "/chatroom/workers";
  if (
    notification.kind === "local_ai_operation_finished" ||
    notification.kind === "local_ai_operation_failed"
  )
    return "/chatroom/local-ai";
  return "/gateway/limits";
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

/** Sealed-body budget; resources are added whole until the next one would pass it. */
const WORKER_LOAD_BODY_MAX = 160;

/**
 * Sealed body of a Worker load notification: the Worker name, then each crossed resource with its
 * percent (`Build machine: CPU 96% · Memory 91%`). The name is capped and whole resources are
 * appended only while the body fits the sealed budget, so a long mount path can truncate the tail
 * of the list but never the budget itself.
 */
export function workerLoadNotificationBody(parts: {
  worker: string;
  resources: readonly { label: string; percent: number }[];
}): string {
  const worker = parts.worker.trim().slice(0, 40) || "Worker";
  const prefix = `${worker}:`;
  let body = prefix;
  for (const resource of parts.resources) {
    const item = ` ${resource.label} ${Math.round(resource.percent)}%`;
    const next = body === prefix ? `${body}${item}` : `${body} ·${item}`;
    if (next.length > WORKER_LOAD_BODY_MAX) break;
    body = next;
  }
  if (body === prefix && parts.resources[0]) {
    const only = parts.resources[0];
    return `${prefix} ${only.label} ${Math.round(only.percent)}%`.slice(0, WORKER_LOAD_BODY_MAX);
  }
  return body;
}

/** Sealed-body budget for a local-AI operation outcome, matching the sealing bound. */
const LOCAL_AI_OPERATION_BODY_MAX = 160;

/**
 * Sealed body of a local-AI operation notification: the operation in words (`Pull finished`),
 * the Worker it ran on, the backend where the unsigned routing hint named one, and the fixed
 * error code on failure. The model is deliberately absent — the command payload is sealed and
 * erased on claim, so the server never knows it; the Local AI panel the notification opens
 * carries the model, the readable explanation, and any engine output.
 */
export function localAiOperationNotificationBody(parts: {
  operation: string;
  worker: string;
  engine?: string;
  errorCode?: string;
}): string {
  const worker = parts.worker.trim().slice(0, 40) || "Worker";
  const engine = parts.engine?.trim() ? ` · ${parts.engine.trim().slice(0, 40)}` : "";
  const code = parts.errorCode?.trim() ? ` · ${parts.errorCode.trim()}` : "";
  return `${parts.operation} on ${worker}${engine}${code}`
    .slice(0, LOCAL_AI_OPERATION_BODY_MAX)
    .trimEnd();
}
