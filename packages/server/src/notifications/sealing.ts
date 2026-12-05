import { notificationAad } from "contracts/notifications/contract";
import { and, eq } from "drizzle-orm";
import { sealBox, utf8 } from "radium-crypto";

import { e2eeIdentities } from "platform/db/schema/e2ee";
import type { Database } from "platform/ports/types";

/** Bounds of the sealed content; the box is padded to the `short` size class. */
const TITLE_MAX = 80;
const BODY_MAX = 160;

export type SealedNotification = { keyId: string; box: Uint8Array };

/**
 * Seals `{ title, body }` to the recipient's active identity key, bound to the recipient, the
 * workspace and the notification id (`notificationAad`, byte-identical to the Convex AAD). The
 * server holds the title and body only here, in memory, and never stores them: a user without an
 * active identity (no recipient key) or a seal that fails yields `null`, and the row stays
 * generic. There is never a plaintext fallback.
 */
export async function sealNotificationContent(
  db: Database,
  input: {
    userId: string;
    workspaceId: string | null;
    id: string;
    title: string;
    body: string;
  },
): Promise<SealedNotification | null> {
  const [identity] = await db
    .select({ keyId: e2eeIdentities.keyId, publicKey: e2eeIdentities.encryptionPublicKey })
    .from(e2eeIdentities)
    .where(and(eq(e2eeIdentities.userId, input.userId), eq(e2eeIdentities.status, "active")))
    .limit(1);
  if (!identity) return null;

  try {
    const box = await sealBox({
      recipientPublicKey: new Uint8Array(identity.publicKey),
      plaintext: utf8(
        JSON.stringify({
          title: input.title.slice(0, TITLE_MAX),
          body: input.body.slice(0, BODY_MAX),
        }),
      ),
      aad: notificationAad(input.userId, input.workspaceId, input.id),
      pad: "short",
    });
    return { keyId: identity.keyId, box };
  } catch {
    return null;
  }
}
