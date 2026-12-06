import { TRPCError } from "@trpc/server";
import type { ChatCapsuleInput } from "contracts/e2ee/chat-keys";
import { MAX_MESSAGE_ENVELOPE_BYTES } from "contracts/e2ee/chat-keys";
import {
  CAPSULE_BYTES,
  createCapsule,
  decodeCapsule,
  decodeEnvelope,
  encodeCapsule,
  sealBox,
  sealWithCapsule,
  toBase64Url,
  utf8,
} from "radium-crypto";

/*
 * Sealed chat content (docs/deprecated/E2EE/Data.md). Clients and the server's chat turn seal; the server
 * only checks shapes it can see (capsule encoding, envelope header, epochs, sizes) and never opens
 * stored content. AAD names (`aisdk_chats`, `chat_messages`, `e2ee_capsules`) are the Convex table
 * names and must not follow SQL renames.
 */

/** Refuses malformed sealed content without echoing it (Convex `E2EE_CONTENT_INVALID`). */
export function invalidSealedContent(): never {
  throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid encrypted content." });
}

/** A capsule must decode and carry the id it is stored under. */
export function validateChatCapsule(capsule: ChatCapsuleInput): void {
  try {
    if (toBase64Url(decodeCapsule(capsule.capsule).capsuleId) !== capsule.capsuleId) {
      invalidSealedContent();
    }
  } catch {
    invalidSealedContent();
  }
}

/** A title or queue box: sealed to chat key `epoch`, larger than a bare capsule. */
export function validateChatBox(box: { epoch: number; box: Uint8Array }, epoch: number): void {
  if (box.epoch !== epoch || box.box.byteLength <= CAPSULE_BYTES) invalidSealedContent();
}

/** A message envelope must be a capsule envelope of the write batch's capsule. */
export function validateMessageEnvelope(envelope: Uint8Array, capsuleId: string): void {
  if (envelope.byteLength > MAX_MESSAGE_ENVELOPE_BYTES) invalidSealedContent();
  try {
    const decoded = decodeEnvelope(envelope);
    if (decoded.kind !== "capsule" || toBase64Url(decoded.keyRef) !== capsuleId) {
      invalidSealedContent();
    }
  } catch {
    invalidSealedContent();
  }
}

/** Where server-sealed chat content goes: the chat's AAD parent and current public key. */
export type ChatSealing = {
  workspace: string;
  e2eeId: string;
  epoch: number;
  publicKey: Uint8Array;
};

/** One sealed message row of a write batch. */
export type SealedMessageRow = {
  position: number;
  messageId: string;
  revision: number;
  envelope: Uint8Array;
};

/**
 * Seals the messages of one turn under one fresh capsule. Rows whose stored revision the client
 * reported unchanged (`revisions[messageId] === head.revision`, same id at the same position) are
 * skipped, except the response message. Returns the capsule and the rows to write.
 */
export async function sealChatMessages(
  target: ChatSealing,
  input: {
    messages: Array<{ id: string }>;
    heads: Map<number, { messageId: string; revision: number }>;
    revisions?: Record<string, number>;
    responseMessageId?: string;
    /** First position written (custody release appends after existing native rows). */
    positionOffset?: number;
  },
): Promise<{ capsule: ChatCapsuleInput; rows: SealedMessageRow[] }> {
  const { capsule, capsuleKey } = await createCapsule({
    recipientPublicKey: target.publicKey,
    aad: {
      workspace: target.workspace,
      table: "e2ee_capsules",
      parent: target.e2eeId,
      record: String(target.epoch),
      field: "capsule",
    },
  });
  const capsuleId = toBase64Url(capsule.capsuleId);
  const rows: SealedMessageRow[] = [];
  try {
    for (const [index, message] of input.messages.entries()) {
      const position = index + (input.positionOffset ?? 0);
      const head = input.heads.get(position);
      if (
        head &&
        head.messageId === message.id &&
        input.revisions?.[message.id] === head.revision &&
        message.id !== input.responseMessageId
      ) {
        continue;
      }
      rows.push({
        position,
        messageId: message.id,
        revision: (head?.revision ?? 0) + 1,
        envelope: await sealWithCapsule({
          capsuleKey,
          capsuleId: capsule.capsuleId,
          plaintext: utf8(JSON.stringify(message)),
          pad: "content",
          aad: {
            workspace: target.workspace,
            table: "chat_messages",
            parent: target.e2eeId,
            record: message.id,
            field: "message",
          },
        }),
      });
    }
  } finally {
    capsuleKey.fill(0);
  }
  return {
    capsule: { capsuleId, chatEpoch: target.epoch, capsule: encodeCapsule(capsule) },
    rows,
  };
}

/** Seals a generated `{ title, emoji }` to the chat's current key. */
export async function sealChatTitle(
  target: ChatSealing,
  title: { title: string; emoji: string },
): Promise<{ epoch: number; box: Uint8Array }> {
  return {
    epoch: target.epoch,
    box: await sealBox({
      recipientPublicKey: target.publicKey,
      plaintext: utf8(JSON.stringify(title)),
      pad: "short",
      aad: {
        workspace: target.workspace,
        table: "aisdk_chats",
        parent: target.e2eeId,
        record: String(target.epoch),
        field: "title",
      },
    }),
  };
}
