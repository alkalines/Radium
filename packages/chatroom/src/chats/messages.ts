import { and, eq, gte } from "drizzle-orm";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { chatMessages, e2eeCapsules } from "platform/db/schema/chats";
import type { Database } from "platform/ports/types";
import { type ChatSealing, invalidSealedContent, sealChatMessages } from "./sealing";

/** Stored head of one message row: enough to skip rewriting unchanged messages. */
export type MessageHead = { messageId: string; revision: number };

/** Heads of every stored message of a chat, by position. Reads no content. */
export async function messageHeads(
  db: Database,
  chatId: string,
): Promise<Map<number, MessageHead>> {
  const rows = await db
    .select({
      position: chatMessages.position,
      messageId: chatMessages.messageId,
      revision: chatMessages.revision,
    })
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chatId));
  return new Map(rows.map((row) => [row.position, row]));
}

/**
 * Seals `messages` (the whole history as the turn sees it) to the chat's key and replaces the
 * stored history with it in the caller's transaction: changed positions are rewritten under one
 * new capsule, positions past the end are deleted (a regenerate shortens history). Messages the
 * client reported at their stored revision (`revisions`) are skipped, except `responseMessageId`.
 * The chat row must be locked by the caller, which serializes writers. Returns the heads now
 * stored, for a later save of the same turn.
 */
export async function saveSealedMessages(
  tx: Database,
  chatId: string,
  target: ChatSealing,
  input: {
    messages: Array<{ id: string }>;
    revisions?: Record<string, number>;
    responseMessageId?: string;
  },
): Promise<Map<number, MessageHead>> {
  const heads = await messageHeads(tx, chatId);
  const sealed = await sealChatMessages(target, { ...input, heads });
  const length = input.messages.length;

  // Every position below the new length must end up stored: written now or kept as is.
  for (let position = 0; position < length; position++) {
    if (!heads.has(position) && !sealed.rows.some((row) => row.position === position)) {
      invalidSealedContent();
    }
  }

  if (sealed.rows.length > 0) {
    await tx.insert(e2eeCapsules).values({
      id: newId(),
      chatId,
      capsuleId: sealed.capsule.capsuleId,
      chatEpoch: sealed.capsule.chatEpoch,
      capsule: toBuffer(sealed.capsule.capsule),
    });
  }
  await tx
    .delete(chatMessages)
    .where(and(eq(chatMessages.chatId, chatId), gte(chatMessages.position, length)));
  for (const row of sealed.rows) {
    const value = {
      messageId: row.messageId,
      revision: row.revision,
      capsuleId: sealed.capsule.capsuleId,
      envelope: toBuffer(row.envelope),
    };
    await tx
      .insert(chatMessages)
      .values({ id: newId(), chatId, position: row.position, ...value })
      .onConflictDoUpdate({ target: [chatMessages.chatId, chatMessages.position], set: value });
  }

  const next = new Map([...heads].filter(([position]) => position < length));
  for (const row of sealed.rows) {
    next.set(row.position, { messageId: row.messageId, revision: row.revision });
  }
  return next;
}
