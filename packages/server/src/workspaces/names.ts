import { TRPCError } from "@trpc/server";
import { MAX_SEALED_NAME_BYTES, type SealedName } from "contracts/workspaces/names";
import { and, eq, isNull, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  CAPSULE_BYTES,
  decodeCapsule,
  decodeEnvelope,
  fromBase64Url,
  toBase64Url,
} from "radium-crypto";

/** The stored form of a sealed name (`sealedNameColumns()` in `src/db/schema/workspaces.ts`). */
export type StoredSealedName = {
  nameBox: Uint8Array | null;
  nameKeyId: string | null;
  nameEpoch: number | null;
};

/** Wire form of stored sealed name columns; `null` when the row has the default name. */
export function sealedNameOutput(row: StoredSealedName): SealedName | null {
  if (row.nameBox === null || row.nameKeyId === null || row.nameEpoch === null) return null;
  return { keyId: row.nameKeyId, epoch: row.nameEpoch, box: toBase64Url(row.nameBox) };
}

const invalidName = () =>
  new TRPCError({ code: "BAD_REQUEST", message: "Invalid encrypted name." });

/** Decodes a base64url box straight into the `bytea` column type (Node `Buffer`). */
function decodeBox(text: string): Buffer {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(text);
  } catch {
    throw invalidName();
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Checks a sealed name a client wants to store and returns its columns. The server cannot open
 * it; it checks what it can: the box is a capsule plus an envelope of one suite within the size
 * cap, sealed to the workspace's current epoch (`keyEpoch`, a request-scoped read; the `UPDATE`
 * re-checks it atomically). Matching `keyId` against that epoch's member key needs the epoch rows,
 * which arrive with workspace keys (T7.2).
 */
export function storedSealedName(name: SealedName, keyEpoch: number | null) {
  if (keyEpoch === null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Set up workspace encryption before editing names.",
    });
  }
  if (name.epoch !== keyEpoch) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Encrypted name requires the current workspace member key.",
    });
  }

  const box = decodeBox(name.box);
  if (box.byteLength <= CAPSULE_BYTES || box.byteLength > MAX_SEALED_NAME_BYTES) {
    throw invalidName();
  }
  try {
    const capsule = decodeCapsule(box.subarray(0, CAPSULE_BYTES));
    const envelope = decodeEnvelope(box.subarray(CAPSULE_BYTES));
    if (capsule.suite !== envelope.suite) throw invalidName();
  } catch {
    throw invalidName();
  }

  return { nameBox: box, nameKeyId: name.keyId, nameEpoch: name.epoch };
}

/**
 * SQL condition "the row still holds `expected`" for a compare-and-set name update: the client
 * edits the name it opened, so a concurrent edit (or a name it never saw) is refused instead of
 * being overwritten.
 */
export function sealedNameIs(
  table: { nameBox: AnyPgColumn; nameKeyId: AnyPgColumn; nameEpoch: AnyPgColumn },
  expected: SealedName | null,
): SQL | undefined {
  if (expected === null) return isNull(table.nameBox);
  return and(
    eq(table.nameBox, decodeBox(expected.box)),
    eq(table.nameKeyId, expected.keyId),
    eq(table.nameEpoch, expected.epoch),
  );
}

/** What a refused compare-and-set reports. */
export function staleNameError() {
  return new TRPCError({
    code: "CONFLICT",
    message: "Encrypted name changed; reopen the editor before saving.",
  });
}
