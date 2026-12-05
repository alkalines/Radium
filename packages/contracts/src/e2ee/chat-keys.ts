import {
  CAPSULE_BYTES,
  ENCRYPTION_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  SUITE_1,
} from "radium-crypto";
import { z } from "zod";

import { chatScopeSchema, MAX_CHAT_MEMBERS } from "../chatroom/chat";
import { bytesField, keyIdSchema } from "./account";
import { boxField, MAX_SEALED_KEY_BYTES, positiveIntSchema, userIdSchema } from "./keys";

/*
 * Wire format of chat key records and sealed chat content (docs/deprecated/E2EE/Keys.md "Chats",
 * docs/deprecated/E2EE/Data.md). Byte values are unpadded base64url; inputs decode to bytes.
 */

/** Newest chat key epochs `chatKeys` returns without an explicit `epoch`. */
export const CHAT_KEY_EPOCH_WINDOW = 32;
/** Wraps one call may store. */
export const MAX_CHAT_WRAPS = 1000;
/** Largest sealed title box (`{ title, emoji }`). */
export const MAX_SEALED_TITLE_BYTES = 2048;
/** Largest sealed queued prompt. */
export const MAX_SEALED_QUEUE_BYTES = 64 * 1024;
/** Largest sealed message envelope. */
export const MAX_MESSAGE_ENVELOPE_BYTES = 1024 * 1024;

export const CHAT_WRAP_RECIPIENTS = ["workspace", "identity"] as const;

/**
 * A chat key epoch's public half. Unsigned only when a chat is created on a locked device;
 * `bindingSignature` (over the chat id and audience) needs the original signature, and
 * `bindingMembers` the binding.
 */
export const chatKeyInputSchema = z.strictObject({
  epoch: positiveIntSchema,
  keyId: keyIdSchema,
  suite: z.literal(SUITE_1),
  publicKey: bytesField(ENCRYPTION_PUBLIC_KEY_BYTES),
  signerKeyId: keyIdSchema.optional(),
  signature: bytesField(SIGNATURE_BYTES).optional(),
  bindingSignature: bytesField(SIGNATURE_BYTES).optional(),
  /** Canonical (sorted, unique) raw picked members the binding signed; `shared` bindings only. */
  bindingMembers: z.array(userIdSchema).max(1000).optional(),
});

/** A chat seed sealed to a workspace member key epoch or to one identity. */
export const wrapInputSchema = z.discriminatedUnion("recipient", [
  z.strictObject({
    chatEpoch: positiveIntSchema,
    recipient: z.literal("workspace"),
    workspaceEpoch: positiveIntSchema,
    recipientKeyId: keyIdSchema,
    sealed: boxField(MAX_SEALED_KEY_BYTES),
  }),
  z.strictObject({
    chatEpoch: positiveIntSchema,
    recipient: z.literal("identity"),
    userId: userIdSchema,
    recipientKeyId: keyIdSchema,
    sealed: boxField(MAX_SEALED_KEY_BYTES),
  }),
]);

/** A new chat's first epoch and the wraps covering its audience. */
export const chatKeysSetupSchema = z.strictObject({
  /** The chat's AAD parent: 16 random client bytes. */
  e2eeId: keyIdSchema,
  epoch: chatKeyInputSchema,
  wraps: z.array(wrapInputSchema).max(MAX_CHAT_WRAPS),
});

/** A box sealed to chat key `epoch`. */
export function sealedBoxSchema(maxBytes: number) {
  return z.strictObject({ epoch: positiveIntSchema, box: boxField(maxBytes) });
}

/** The capsule of one sealed write batch. */
export const chatCapsuleSchema = z.strictObject({
  capsuleId: keyIdSchema,
  chatEpoch: positiveIntSchema,
  capsule: bytesField(CAPSULE_BYTES),
});

export type ChatKeyInput = z.output<typeof chatKeyInputSchema>;
export type WrapInput = z.output<typeof wrapInputSchema>;
export type ChatKeysSetup = z.output<typeof chatKeysSetupSchema>;
export type ChatKeysSetupWire = z.input<typeof chatKeysSetupSchema>;
export type ChatCapsuleInput = z.output<typeof chatCapsuleSchema>;

export const chatKeyRowSchema = z.object({
  epoch: z.number(),
  keyId: z.string(),
  suite: z.number(),
  publicKey: z.string(),
  signerUserId: z.string().nullable(),
  signerKeyId: z.string().nullable(),
  signature: z.string().nullable(),
  bindingSignature: z.string().nullable(),
  bindingMembers: z.array(z.string()).nullable(),
  createdAt: z.number(),
});

export const chatWrapRowSchema = z.object({
  id: z.string(),
  chatEpoch: z.number(),
  recipient: z.enum(CHAT_WRAP_RECIPIENTS),
  userId: z.string().nullable(),
  workspaceEpoch: z.number().nullable(),
  recipientKeyId: z.string(),
  sealed: z.string(),
});

/**
 * Key state of one chat for a reader: public epochs (the newest window, or one requested epoch)
 * and only the wraps the caller can use (their identity wraps and workspace wraps).
 */
export const chatKeysResultSchema = z.object({
  chat: z.string(),
  workspace: z.string(),
  e2eeId: z.string(),
  keyEpoch: z.number(),
  scope: chatScopeSchema,
  creatorId: z.string(),
  rekey: z.boolean(),
  workspaceKeyEpoch: z.number().nullable(),
  /** The chat's current key epoch predates the workspace's current key; rotate before writing. */
  staleForWorkspace: z.boolean(),
  /** Picked members of a shared chat (not the creator). */
  members: z.array(z.string()).max(MAX_CHAT_MEMBERS),
  epochs: z.array(chatKeyRowSchema),
  wraps: z.array(chatWrapRowSchema),
});

export type ChatKeysResult = z.infer<typeof chatKeysResultSchema>;
export type ChatKeyRow = z.infer<typeof chatKeyRowSchema>;
export type ChatWrapRow = z.infer<typeof chatWrapRowSchema>;
