import type { EncryptedFileFields } from "contracts/files";
import {
  createCapsule,
  deriveObjectKey,
  encodeCapsule,
  generateEncryptionKeyPair,
  randomBytes,
  sealSym,
  toBase64Url,
} from "radium-crypto";

import { newId } from "platform/db/id";
import { chatMembers, chats } from "platform/db/schema/chats";
import type { Database } from "platform/ports/types";

/** What a client produces to attach a file: the sealed bytes, upload fields and the URL fragment parts. */
export type SealedFile = {
  envelope: Uint8Array;
  fields: EncryptedFileFields;
  fragment: { fileId: string; e2eeParent: string; objectKey: Uint8Array };
};

/**
 * Seals `plaintext` as a chat attachment the way a client does (object key derived from a batch
 * capsule, AAD `chat_files`/`bytes`), for the chat whose `e2eeId` is `e2eeParent`.
 */
export async function sealFile(
  workspaceId: string,
  plaintext: Uint8Array,
  options: { e2eeParent?: string; contentType?: string } = {},
): Promise<SealedFile> {
  const fileId = toBase64Url(randomBytes(16));
  const e2eeParent = options.e2eeParent ?? toBase64Url(randomBytes(16));
  const recipient = await generateEncryptionKeyPair();
  const { capsule, capsuleKey } = await createCapsule({
    recipientPublicKey: recipient.publicKey,
    aad: {
      workspace: workspaceId,
      table: "e2ee_capsules",
      parent: e2eeParent,
      record: "1",
      field: "capsule",
    },
  });
  const objectKey = await deriveObjectKey({
    capsuleKey,
    table: "chat_files",
    recordId: fileId,
    field: "bytes",
  });
  const envelope = await sealSym({
    key: objectKey,
    keyRef: capsule.capsuleId,
    plaintext,
    pad: "content",
    aad: {
      workspace: workspaceId,
      table: "chat_files",
      parent: e2eeParent,
      record: fileId,
      field: "bytes",
    },
  });
  return {
    envelope,
    fields: {
      fileId,
      e2eeParent,
      capsule: toBase64Url(encodeCapsule(capsule)),
      chatEpoch: 1,
      contentType: options.contentType ?? "image/png",
    },
    fragment: { fileId, e2eeParent, objectKey },
  };
}

/** Inserts a chat row directly (no keys), with picked `members` for `shared` chats. */
export async function insertChatRow(
  db: Database,
  input: {
    workspaceId: string;
    userId: string;
    scope: "personal" | "shared" | "workspace";
    members?: string[];
  },
): Promise<{ id: string; e2eeId: string }> {
  const id = newId();
  const e2eeId = toBase64Url(randomBytes(16));
  await db.insert(chats).values({
    id,
    workspaceId: input.workspaceId,
    userId: input.userId,
    scope: input.scope,
    e2eeId,
    keyEpoch: 1,
  });
  if (input.members?.length) {
    await db
      .insert(chatMembers)
      .values(
        input.members.map((userId) => ({ chatId: id, userId, workspaceId: input.workspaceId })),
      );
  }
  return { id, e2eeId };
}
