import { notificationAad } from "contracts/notifications/contract";
import { fromBase64Url, openBox } from "radium-crypto";

import { keyManager, withRememberedIdentity } from "./key-manager";

/** What `notifications.recent` and a Web Push payload carry about one sealed notification. */
type SealedNotification = {
  id: string;
  userId: string;
  workspace?: string;
  /** The box is unpadded base64url. */
  sealed?: { keyId: string; box: string };
};

/** Authenticate and parse notification content; never return partial or malformed plaintext. */
export async function openNotificationBox(
  notification: SealedNotification,
  seed: Uint8Array,
): Promise<{ title: string; body: string } | null> {
  if (!notification.sealed) return null;
  try {
    const plaintext = await openBox({
      seed,
      box: fromBase64Url(notification.sealed.box),
      aad: notificationAad(notification.userId, notification.workspace, notification.id),
      pad: "short",
    });
    try {
      const value: unknown = JSON.parse(new TextDecoder().decode(plaintext));
      if (
        value &&
        typeof value === "object" &&
        "title" in value &&
        "body" in value &&
        typeof value.title === "string" &&
        typeof value.body === "string"
      ) {
        return { title: value.title, body: value.body };
      }
      return null;
    } finally {
      plaintext.fill(0);
    }
  } catch {
    return null;
  }
}

/**
 * Opens one authenticated notification; malformed or unavailable content stays generic. `remembered`
 * (the service worker) reads the device's remembered identity instead of the unlocked key manager.
 */
export async function openNotification(
  notification: SealedNotification,
  remembered = false,
): Promise<{ title: string; body: string } | null> {
  const sealed = notification.sealed;
  if (!sealed) return null;
  try {
    const open = (identity: { encryption: { seed: Uint8Array } }) =>
      openNotificationBox(notification, identity.encryption.seed);
    if (remembered) return await withRememberedIdentity(notification.userId, sealed.keyId, open);
    const before = keyManager.getSnapshot();
    if (
      before.state !== "unlocked" ||
      before.userId !== notification.userId ||
      before.keyId !== sealed.keyId
    )
      return null;
    const content = await keyManager.useAmk(async (_, identity) => open(identity));
    const after = keyManager.getSnapshot();
    return after.state === "unlocked" &&
      after.userId === before.userId &&
      after.keyId === before.keyId
      ? content
      : null;
  } catch {
    return null;
  }
}
