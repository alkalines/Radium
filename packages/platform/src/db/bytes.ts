/** Bytes as Drizzle's `bytea` column type (Node `Buffer`), without copying. */
export function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
