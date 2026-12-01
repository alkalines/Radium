import { CAPSULE_BYTES, decodeCapsule, toBase64Url } from "radium-crypto";
import { z } from "zod";

import { decodeExactBytes } from "./e2ee/account";

/** Largest accepted attachment (plaintext). The web Composer checks the same limit before sealing. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/**
 * Largest stored blob: every attachment is an E2EE envelope. Content padding adds at most one
 * 4 KiB page; the envelope adds a 31-byte header and a 16-byte tag.
 */
export const MAX_ENCRYPTED_FILE_BYTES = MAX_FILE_BYTES + 4096 + 47;

/** Bytes of a file id and of an AAD parent in the wire form (`fileId`, `e2eeParent`). */
export const FILE_ID_BYTES = 16;

/** Bytes of the per-file object key carried in a URL fragment. */
export const FILE_OBJECT_KEY_BYTES = 32;

/** A bare `type/subtype` token pair; the declared media type of an attachment must stay inert. */
export const MEDIA_TYPE_PATTERN = /^[\w!#$&^.+-]{1,64}\/[\w!#$&^.+-]{1,64}$/;

/** Unpadded base64url of exactly {@link FILE_ID_BYTES} bytes. */
const idText = z.string().refine((text) => decodeExactBytes(text, FILE_ID_BYTES) !== null, {
  message: "expected 16 bytes",
});

/**
 * The E2EE metadata form fields of `files.upload`, next to `workspace` and `file` (the sealed
 * bytes). The server stores them with the blob and checks only their shape: it cannot open them.
 * File names are never sent; they live inside the sealed message.
 *
 * - `fileId`: client-chosen AAD record id of the file (`chat_files` / `bytes`).
 * - `e2eeParent`: AAD parent, the `e2eeId` of the chat the file is sealed for.
 * - `capsule`: the batch capsule the object key derives from (`CAPSULE_BYTES`).
 * - `chatEpoch`: the chat key epoch that capsule is sealed to.
 * - `contentType`: declared media type, metadata only.
 */
export const encryptedFileFieldsSchema = z.object({
  fileId: idText,
  e2eeParent: idText,
  capsule: z.string().superRefine((text, ctx) => {
    const bytes = decodeExactBytes(text, CAPSULE_BYTES);
    if (!bytes) return ctx.addIssue({ code: "custom", message: "invalid capsule" });
    try {
      decodeCapsule(bytes);
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid capsule" });
    }
  }),
  contentType: z.string().regex(MEDIA_TYPE_PATTERN),
  chatEpoch: z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .transform(Number)
    .pipe(z.number().int().max(2_147_483_647)),
});

export type EncryptedFileFields = z.infer<typeof encryptedFileFieldsSchema>;

/** What `files.upload` returns; `id` is also the path segment of `GET /api/files/:id`. */
export const fileUploadSchema = z.object({
  id: z.string(),
  /** Bytes of the stored envelope. */
  size: z.number().int().nonnegative(),
  /** The declared media type as stored; the download itself is always opaque bytes. */
  contentType: z.string(),
  /** Lowercase hex SHA-256 of the stored envelope, computed by the server. */
  sha256: z.string(),
});

export type FileUpload = z.infer<typeof fileUploadSchema>;

/** Path of a file download. Same origin as the app, so cookies apply. */
export function fileUrl(id: string): string {
  return `/api/files/${encodeURIComponent(id)}`;
}

/** Fragment marker and version of an attachment object key. */
export const FILE_FRAGMENT_PREFIX = "rf1.";

/**
 * The URL of an attachment inside a message's AI SDK UI file part:
 *
 * `/api/files/<id>#rf1.<fileId>.<e2eeParent>.<objectKey>`
 *
 * `<id>` is the server's file id. The fragment never reaches the server in an HTTP request; it
 * only appears in plaintext message parts a client hands the chat turn, which then links the
 * file to the chat (`storedFileIds`) and opens it for the model (`inlineStoredFiles`). `fileId`
 * and `e2eeParent` are the AAD record and parent the bytes were sealed under; `objectKey` is the
 * 32-byte key of that one object. The URL may be absolute with the site origin. Parts whose URL
 * has this path but a malformed fragment are refused, never skipped.
 */
export function encryptedFileUrl(
  id: string,
  fragment: { fileId: string; e2eeParent: string; objectKey: Uint8Array },
): string {
  return `${fileUrl(id)}#${FILE_FRAGMENT_PREFIX}${fragment.fileId}.${fragment.e2eeParent}.${toBase64Url(fragment.objectKey)}`;
}

/** Most files one create/fork/turn may attach. */
export const MAX_CHAT_FILES = 100;
