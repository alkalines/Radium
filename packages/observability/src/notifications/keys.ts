import type { InvalidationKey } from "platform/live/invalidations";

/** Query keys of `notifications.*` for the invalidation feed. */
export const recentNotificationsKey: InvalidationKey = { path: ["notifications", "recent"] };
export const notificationPreferencesKey: InvalidationKey = {
  path: ["notifications", "preferences"],
};
export const pushDevicesKey: InvalidationKey = { path: ["notifications", "devices"] };
