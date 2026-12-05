import type { SessionNotificationKind } from "contracts/notifications/contract";

import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { announceNotification, notifyBestEffort } from "./notify";

// Which kind a finished Chatroom request deserves is turn-end interpretation and lives with the
// chatroom (`chats/turn.ts`); this domain only delivers the kind it is handed, through the
// chatroom package's NotifyPort (wired by the host composition root).

/**
 * Notifies the user who sent a Session's request, outside any transaction of the caller (the
 * Chatroom turn end): never throws, so the saved turn is never failed by an alert.
 */
export async function notifySession(
  deps: { db: Database; kv: Kv },
  input: {
    userId: string;
    workspaceId: string;
    chatId: string;
    kind: SessionNotificationKind;
  },
): Promise<void> {
  await announceNotification(deps.kv, await notifyBestEffort(deps.db, input));
}
