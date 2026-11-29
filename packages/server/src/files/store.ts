import { createHash } from "node:crypto";

import { MAX_FILE_BYTES, type FileUpload } from "contracts/files";
import { files, type FileRow } from "../db/schema/files";
import { newId } from "../db/id";
import type { Blobs } from "../ports/blobs";
import type { Database } from "../ports/types";

const FALLBACK_CONTENT_TYPE = "application/octet-stream";

// A bare `type/subtype` token pair, so a stored value can never smuggle header syntax.
const CONTENT_TYPE_PATTERN = /^[\w!#$&^.+-]{1,64}\/[\w!#$&^.+-]{1,64}$/;

/**
 * Reduces a client-declared media type to a bare lowercase `type/subtype`, dropping parameters
 * (`text/html; charset=utf-8` → `text/html`). Anything else becomes `application/octet-stream`.
 * The result is metadata only: downloads force `attachment` for every type outside the image
 * allow-list, so a declared type never makes the browser run uploaded content.
 */
export function normalizeContentType(declared: string): string {
  const bare = declared.split(";", 1)[0]!.trim().toLowerCase();
  return CONTENT_TYPE_PATTERN.test(bare) ? bare : FALLBACK_CONTENT_TYPE;
}

/**
 * Writes the bytes under a fresh server-generated id, then records the metadata row. The blob is
 * written first: a crash in between leaves an unreferenced blob (swept by T6.6) rather than a row
 * pointing at nothing. Bytes beyond {@link MAX_FILE_BYTES} are refused here too, so no caller can
 * skip the cap.
 */
export async function saveFile(
  ports: { db: Database; blobs: Blobs },
  input: { workspaceId: string; uploaderId: string; contentType: string; bytes: Uint8Array },
): Promise<FileUpload> {
  if (input.bytes.byteLength > MAX_FILE_BYTES) {
    throw new RangeError(`File is ${input.bytes.byteLength} bytes, above ${MAX_FILE_BYTES}.`);
  }

  const id = newId();
  const contentType = normalizeContentType(input.contentType);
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
    });
  } catch (error) {
    // Best effort: a failed cleanup only leaves an orphan blob, which the sweep removes.
    await ports.blobs.removeItem(id).catch(() => {});
    throw error;
  }

  return { id, size: input.bytes.byteLength, contentType, sha256 };
}

/**
 * Reads a whole blob into memory (at most {@link MAX_FILE_BYTES}; neither driver streams).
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
