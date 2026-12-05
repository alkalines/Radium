import { createHash } from "node:crypto";

import {
  MAX_ENCRYPTED_FILE_BYTES,
  type EncryptedFileFields,
  type FileUpload,
} from "contracts/files";
import { fromBase64Url } from "radium-crypto";

import { toBuffer } from "../db/bytes";
import { files, type FileRow } from "../db/schema/files";
import { newId } from "../db/id";
import type { Blobs } from "../ports/blobs";
import type { Database } from "../ports/types";

/**
 * Writes the sealed bytes under a fresh server-generated id, then records the metadata row. The
 * blob is written first: a crash in between leaves an unreferenced blob (not swept, see
 * `files:sweep`) rather than a row pointing at nothing. Bytes beyond
 * {@link MAX_ENCRYPTED_FILE_BYTES} are refused here too, so no caller can skip the cap. `fields`
 * come from `encryptedFileFieldsSchema`; the declared media type is already a bare token pair.
 */
export async function saveFile(
  ports: { db: Database; blobs: Blobs },
  input: {
    workspaceId: string;
    uploaderId: string;
    fields: EncryptedFileFields;
    bytes: Uint8Array;
  },
): Promise<FileUpload> {
  if (input.bytes.byteLength > MAX_ENCRYPTED_FILE_BYTES) {
    throw new RangeError(
      `File is ${input.bytes.byteLength} bytes, above ${MAX_ENCRYPTED_FILE_BYTES}.`,
    );
  }

  const id = newId();
  const { fields } = input;
  const contentType = fields.contentType.toLowerCase();
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");

  await ports.blobs.setItemRaw(id, input.bytes);

  try {
    await ports.db.insert(files).values({
      id,
      uploaderId: input.uploaderId,
      workspaceId: input.workspaceId,
      size: input.bytes.byteLength,
      contentType,
      sha256,
      e2eeFileId: fields.fileId,
      e2eeParent: fields.e2eeParent,
      capsule: toBuffer(fromBase64Url(fields.capsule)),
      chatEpoch: fields.chatEpoch,
    });
  } catch (error) {
    // Best effort: a failed cleanup only leaves an orphan blob.
    await ports.blobs.removeItem(id).catch(() => {});
    throw error;
  }

  return { id, size: input.bytes.byteLength, contentType, sha256 };
}

/**
 * Reads a whole blob into memory (at most {@link MAX_ENCRYPTED_FILE_BYTES}; neither driver streams).
 * Resolves `null` when the blob is missing.
 */
export async function readFileBytes(
  blobs: Blobs,
  file: Pick<FileRow, "id">,
): Promise<Uint8Array | null> {
  // `fs` yields a Buffer and `s3` an ArrayBuffer; both are normalized to a Uint8Array view.
  const raw: Uint8Array | ArrayBuffer | null = await blobs.getItemRaw(file.id);
  if (raw === null || raw === undefined) return null;
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}
