import { and, asc, eq, inArray } from "drizzle-orm";
import { sealBox, utf8 } from "radium-crypto";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import {
  chats,
  e2eeCapsules,
  e2eeChatKeys,
  e2eeChatKeyWraps,
  chatMessages,
} from "platform/db/schema/chats";
import { e2eeLegacyCustody } from "platform/db/schema/e2ee";
import { openCustodyBox } from "platform/e2ee/custody";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";

import { sealChatMessages, sealChatTitle, type ChatSealing } from "./sealing";

/**
 * Custody release for imported chats (import-convex-export): when a chat receives its first
 * native key epoch with wraps, the legacy plaintext sealed at import (or carried Convex custody
 * boxes) converts to native sealed title/queue/messages under that epoch's key and the sidecars
 * are deleted. Release runs inside the key-creation transaction as a savepoint: any failure
 * keeps every sidecar and never blocks key creation. Decryption checks beyond the key
 * creation procedure's own validation are deliberately not repeated — the procedure already
 * bound and authorized the epoch before this hook runs.
 */

type ChatForRelease = {
  id: string;
  workspaceId: string;
  e2eeId: string;
  keyEpoch: number;
};

type SidecarRow = typeof e2eeLegacyCustody.$inferSelect;

const decoder = new TextDecoder("utf-8", { fatal: true });

function parsePayload(bytes: Uint8Array): Record<string, unknown> {
  const value: unknown = JSON.parse(decoder.decode(bytes));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("custody payload is not an object");
  }
  return value as Record<string, unknown>;
}

/**
 * The message id to seal under. Legacy plaintext rows often carry an empty or missing id
 * (older clients wrote `messageId` only on the row); the sidecar/row id is the stable fallback.
 */
function messageIdOf(value: unknown, fallback: string): string {
  if (typeof value !== "object" || value === null) {
    throw new Error("custody message is malformed");
  }
  const id = (value as Record<string, unknown>).id;
  return typeof id === "string" && id !== "" ? id : fallback;
}

/** Opens every chat/message sidecar of the chat into parsed payloads keyed by sidecar id. */
async function openSidecars(
  store: SecretStore,
  db: Database,
  chat: ChatForRelease,
  rows: SidecarRow[],
): Promise<Map<string, Record<string, unknown>>> {
  const opened = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const plaintext = await openCustodyBox(store, db, {
      table: row.tableName,
      record: row.recordId,
      workspace: chat.workspaceId,
      box: row.box,
    });
    try {
      opened.set(row.id, parsePayload(plaintext));
    } finally {
      plaintext.fill(0);
    }
  }
  return opened;
}

/** Seals a custody queue payload to the chat key; malformed shapes fail the whole release. */
async function sealQueueBox(target: ChatSealing, queue: unknown): Promise<Uint8Array> {
  const q = queue as Record<string, unknown>;
  if (
    typeof queue !== "object" ||
    queue === null ||
    Array.isArray(queue) ||
    typeof q.text !== "string" ||
    typeof q.model !== "string" ||
    !Array.isArray(q.files)
  ) {
    throw new Error("custody queue payload is malformed");
  }
  return sealBox({
    recipientPublicKey: target.publicKey,
    plaintext: utf8(JSON.stringify(queue)),
    aad: {
      workspace: target.workspace,
      table: "aisdk_chats",
      parent: target.e2eeId,
      record: String(target.epoch),
      field: "queue",
    },
    pad: "content",
  });
}

/**
 * Applies a chat sidecar's title/queue to native fields that are still empty (native wins),
 * and returns its embedded messages for message release.
 */
async function applyChatPayload(
  db: Database,
  chat: ChatForRelease,
  target: ChatSealing,
  payload: Record<string, unknown>,
): Promise<Array<{ id: string }>> {
  const [current] = await db
    .select({ sealedTitle: chats.sealedTitle, sealedQueue: chats.sealedQueue })
    .from(chats)
    .where(eq(chats.id, chat.id));
  if (current?.sealedTitle === null && typeof payload.title === "string" && payload.title !== "") {
    const sealed = await sealChatTitle(target, {
      title: payload.title,
      emoji: typeof payload.emoji === "string" ? payload.emoji : "",
    });
    await db
      .update(chats)
      .set({ sealedTitle: toBuffer(sealed.box), sealedTitleEpoch: sealed.epoch })
      .where(eq(chats.id, chat.id));
  }
  if (
    current?.sealedQueue === null &&
    payload.messages_queue !== undefined &&
    payload.messages_queue !== null
  ) {
    const box = await sealQueueBox(target, payload.messages_queue);
    await db
      .update(chats)
      .set({ sealedQueue: toBuffer(box), sealedQueueEpoch: target.epoch })
      .where(eq(chats.id, chat.id));
  }
  if (!Array.isArray(payload.messages)) return [];
  return payload.messages.map((message, index) => {
    const id = messageIdOf(message, `legacy-${index}`);
    return { ...(message as Record<string, unknown>), id } as { id: string };
  });
}

/** Seals released messages after any existing native rows and stores capsule + rows. */
async function releaseMessages(
  db: Database,
  chat: ChatForRelease,
  target: ChatSealing,
  messages: Array<{ id: string }>,
): Promise<void> {
  if (messages.length === 0) return;
  const existing = await db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chat.id))
    .orderBy(asc(chatMessages.position));
  const heads = new Map(
    existing.map((row) => [row.position, { messageId: row.messageId, revision: row.revision }]),
  );
  const offset = existing.reduce((max, row) => Math.max(max, row.position + 1), 0);
  const sealed = await sealChatMessages(target, { messages, heads, positionOffset: offset });
  if (sealed.rows.length === 0) return;
  await db.insert(e2eeCapsules).values({
    id: newId(),
    chatId: chat.id,
    capsuleId: sealed.capsule.capsuleId,
    chatEpoch: sealed.capsule.chatEpoch,
    capsule: toBuffer(sealed.capsule.capsule),
  });
  await db.insert(chatMessages).values(
    sealed.rows.map((row) => ({
      id: newId(),
      chatId: chat.id,
      position: row.position,
      messageId: row.messageId,
      revision: row.revision,
      capsuleId: sealed.capsule.capsuleId,
      envelope: toBuffer(row.envelope),
    })),
  );
}

async function releaseChatCustodyInTx(
  store: SecretStore,
  db: Database,
  chat: ChatForRelease,
): Promise<number> {
  const sidecars = await db
    .select()
    .from(e2eeLegacyCustody)
    .where(eq(e2eeLegacyCustody.chatId, chat.id))
    .orderBy(asc(e2eeLegacyCustody.createdAt));
  const relevant = sidecars.filter(
    (row) => row.tableName === "aisdk_chats" || row.tableName === "chat_messages",
  );
  if (relevant.length === 0) return 0;

  const [key] = await db
    .select()
    .from(e2eeChatKeys)
    .where(and(eq(e2eeChatKeys.chatId, chat.id), eq(e2eeChatKeys.epoch, chat.keyEpoch)));
  if (!key) return 0;
  const [wrap] = await db
    .select({ chatId: e2eeChatKeyWraps.chatId })
    .from(e2eeChatKeyWraps)
    .where(and(eq(e2eeChatKeyWraps.chatId, chat.id), eq(e2eeChatKeyWraps.chatEpoch, chat.keyEpoch)))
    .limit(1);
  if (!wrap) return 0;

  const target: ChatSealing = {
    workspace: chat.workspaceId,
    e2eeId: chat.e2eeId,
    epoch: chat.keyEpoch,
    publicKey: key.publicKey,
  };
  const opened = await openSidecars(store, db, chat, relevant);
  const applied: string[] = [];
  const messages: Array<{ id: string }> = [];

  const chatSidecar = relevant.find((row) => row.tableName === "aisdk_chats");
  if (chatSidecar) {
    messages.push(
      ...(await applyChatPayload(
        db,
        chat,
        target,
        opened.get(chatSidecar.id) as Record<string, unknown>,
      )),
    );
    applied.push(chatSidecar.id);
  }

  const rowPayloads = relevant
    .filter((row) => row.tableName === "chat_messages")
    .map((row) => ({ row, payload: opened.get(row.id) as Record<string, unknown> }))
    .sort((a, b) => {
      const pa =
        typeof a.payload.position === "number" ? a.payload.position : Number.MAX_SAFE_INTEGER;
      const pb =
        typeof b.payload.position === "number" ? b.payload.position : Number.MAX_SAFE_INTEGER;
      return pa - pb;
    });
  for (const { row, payload } of rowPayloads) {
    const id = messageIdOf(payload.message, row.recordId);
    messages.push({ ...(payload.message as Record<string, unknown>), id });
    applied.push(row.id);
  }

  await releaseMessages(db, chat, target, messages);
  await db.delete(e2eeLegacyCustody).where(inArray(e2eeLegacyCustody.id, applied));
  return applied.length;
}

/**
 * Best-effort custody release inside the caller's transaction (a savepoint): converts what it
 * can and swallows failures, leaving sidecars untouched for a later retry.
 */
export async function releaseChatCustody(
  store: SecretStore,
  db: Database,
  chat: ChatForRelease,
): Promise<number> {
  try {
    return await db.transaction(async (tx) => releaseChatCustodyInTx(store, tx, chat));
  } catch {
    return 0;
  }
}
