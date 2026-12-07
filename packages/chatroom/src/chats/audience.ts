import { and, eq, inArray, or } from "drizzle-orm";

import { chatMembers, type ChatRow, chats } from "platform/db/schema/chats";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { workspaceAudience } from "platform/workspaces/access";
import { chatMemberIds } from "./access";

/** Everyone who can read the chat now, for invalidations after a change all of them see. */
export async function chatAudience(
  db: Database,
  chat: Pick<ChatRow, "id" | "userId" | "scope">,
  workspace: { id: string; ownerId: string },
): Promise<string[]> {
  if (chat.scope === "workspace") return workspaceAudience(db, workspace);
  if (chat.scope === "personal") return [chat.userId];
  return [chat.userId, ...(await chatMemberIds(db, chat.id))];
}

/**
 * Tells the chat's readers to refetch it: its metadata, history and keys, and the workspace's chat
 * lists. Call after commit with the audience from before and after a scope change combined.
 */
export async function announceChatChange(
  kv: Kv,
  audience: Iterable<string>,
  chat: { id: string; workspaceId: string },
): Promise<void> {
  await invalidate(kv, audience, [
    { path: ["chats"], input: { chatId: chat.id } },
    { path: ["e2ee", "chatKeys"], input: { chatId: chat.id } },
    { path: ["chats", "list"], input: { workspace: chat.workspaceId } },
    { path: ["chats", "listPinned"], input: { workspace: chat.workspaceId } },
  ]);
}

/**
 * A removed member loses every shared chat: their picked-member rows are deleted, and the chats
 * they were in or created as `shared` are flagged for rekey (a removed creator is no longer a
 * recipient of new epochs). Workspace chats rekey through the workspace key rotation. Set-based,
 * in the removal's transaction.
 */
export async function revokeMemberChats(
  tx: Database,
  workspaceId: string,
  userId: string,
): Promise<void> {
  const picked = tx
    .select({ chatId: chatMembers.chatId })
    .from(chatMembers)
    .where(and(eq(chatMembers.workspaceId, workspaceId), eq(chatMembers.userId, userId)));
  await tx
    .update(chats)
    .set({ rekey: true })
    .where(
      or(
        inArray(chats.id, picked),
        and(
          eq(chats.workspaceId, workspaceId),
          eq(chats.userId, userId),
          eq(chats.scope, "shared"),
        ),
      ),
    );
  await tx
    .delete(chatMembers)
    .where(and(eq(chatMembers.workspaceId, workspaceId), eq(chatMembers.userId, userId)));
}
