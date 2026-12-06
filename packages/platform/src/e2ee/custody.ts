import { and, eq } from "drizzle-orm";
import {
  encryptionPublicKeyFromSeed,
  fromBase64Url,
  generateEncryptionKeyPair,
  openBox,
  sealBox,
  sha256,
  toBase64Url,
  utf8,
} from "radium-crypto";

import { legacyAad } from "contracts/e2ee/keys";
import { sealedNameAad, sealedNameContentSchema } from "contracts/workspaces/names";

export { legacyAad };

import { toBuffer } from "../db/bytes";
import { e2eeLegacyCustody } from "../db/schema/e2ee";
import { projects } from "../db/schema/projects";
import { workspaces } from "../db/schema/workspaces";
import type { Database } from "../ports/types";
import { E2EE_CUSTODY_SECRET } from "../secrets/namespaces";
import type { SecretStore } from "../secrets/store";

/**
 * Deployment custody for historical plaintext (the import-convex-export custody flow, ported
 * from the Convex Phase 9 migration): plaintext rows the new schema cannot carry natively are
 * sealed to the custody keypair whose seed lives in the Secret Store (`e2ee:custody/seed`), and
 * existing custody boxes carry verbatim. Boxes use the legacy AAD domain (`legacy-v1`) so Convex
 * custody envelopes open unchanged. Release converts a sidecar to its native sealed form when
 * the recipient key appears (chat release in the chatroom package, name release here) and
 * deletes the sidecar; until then the content is ciphertext at rest, never plaintext.
 */

/** The custody seed bytes from the Secret Store, or `undefined` when none exists yet. */
export async function custodySeedBytes(
  store: SecretStore,
  db: Database,
): Promise<Uint8Array | undefined> {
  const read = await store.get(db, E2EE_CUSTODY_SECRET);
  if (!read.ok) return undefined;
  const seed = fromBase64Url(read.value);
  if (seed.byteLength !== 32) throw new Error("stored custody seed is not 32 bytes");
  return seed;
}

export type CustodyKey = { seed: Uint8Array; keyId: string; publicKey: Uint8Array };

/** Key ids for custody seals this deployment creates: derived from the public key. */
async function custodyKeyId(publicKey: Uint8Array): Promise<string> {
  const digest = await sha256(publicKey);
  return toBase64Url(digest.subarray(0, 16));
}

/**
 * Loads the custody keypair, creating and storing it (in the caller's transaction when given
 * one) when the deployment has none — e.g. an import from a never-encrypted Convex deployment.
 * The key id is derived from the public key; boxes carried from Convex keep their own key IDs,
 * which release ignores (the seed alone opens them).
 */
export async function loadOrCreateCustodyKey(
  store: SecretStore,
  db: Database,
): Promise<CustodyKey> {
  const existing = await custodySeedBytes(store, db);
  if (existing) {
    const publicKey = await encryptionPublicKeyFromSeed(existing);
    return { seed: existing, keyId: await custodyKeyId(publicKey), publicKey };
  }
  const pair = await generateEncryptionKeyPair();
  try {
    await store.put(db, {
      ...E2EE_CUSTODY_SECRET,
      value: toBase64Url(pair.seed),
      metadata: { kind: "e2ee" },
    });
    return {
      seed: pair.seed,
      keyId: await custodyKeyId(pair.publicKey),
      publicKey: pair.publicKey,
    };
  } catch (error) {
    pair.seed.fill(0);
    throw error;
  }
}

/** Seals legacy plaintext bytes to custody; the caller zeroes `plaintext` when it can. */
export async function sealCustodyBox(
  key: CustodyKey,
  input: { table: string; record: string; workspace?: string; plaintext: Uint8Array },
): Promise<{ keyId: string; epoch: number; box: Uint8Array }> {
  const box = await sealBox({
    recipientPublicKey: key.publicKey,
    plaintext: input.plaintext,
    aad: legacyAad(input.table, input.record, input.workspace),
    pad: "content",
  });
  return { keyId: key.keyId, epoch: 1, box };
}

/** Opens a custody box with the stored seed. Throws when custody is not provisioned. */
export async function openCustodyBox(
  store: SecretStore,
  db: Database,
  input: { table: string; record: string; workspace?: string; box: Uint8Array },
): Promise<Uint8Array> {
  const seed = await custodySeedBytes(store, db);
  if (!seed) throw new Error("custody seed is not provisioned");
  try {
    return await openBox({
      seed,
      box: input.box,
      aad: legacyAad(input.table, input.record, input.workspace),
      pad: "content",
    });
  } finally {
    seed.fill(0);
  }
}

/** One custody sidecar to write at import or release time. */
export type CustodySidecar = {
  workspaceId: string | null;
  chatId: string | null;
  userId: string | null;
  tableName: string;
  recordId: string;
  keyId: string;
  epoch: number;
  box: Uint8Array;
};

/**
 * Releases workspace/project name custody to native name boxes under the workspace's new member
 * key: opens each sidecar, reseals `{name, icon}` with the native name AAD (byte-identical to
 * the legacy domain), and deletes the sidecar. Failures leave sidecars in place — epoch
 * creation must never fail because custody could not release.
 */
export async function releaseNameCustody(
  store: SecretStore,
  db: Database,
  workspaceId: string,
  epoch: { epoch: number; memberKeyId: string; memberPublicKey: Uint8Array },
): Promise<number> {
  const rows = await db
    .select()
    .from(e2eeLegacyCustody)
    .where(
      and(
        eq(e2eeLegacyCustody.workspaceId, workspaceId),
        eq(e2eeLegacyCustody.tableName, "workspaces"),
      ),
    );
  const projectRows = await db
    .select()
    .from(e2eeLegacyCustody)
    .where(
      and(
        eq(e2eeLegacyCustody.workspaceId, workspaceId),
        eq(e2eeLegacyCustody.tableName, "projects"),
      ),
    );
  let released = 0;
  for (const row of [...rows, ...projectRows]) {
    try {
      const plaintext = await openCustodyBox(store, db, {
        table: row.tableName,
        record: row.recordId,
        workspace: workspaceId,
        box: row.box,
      });
      let content: { name: string; icon?: string };
      try {
        content = sealedNameContentSchema.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)),
        );
      } finally {
        plaintext.fill(0);
      }
      const box = await sealBox({
        recipientPublicKey: epoch.memberPublicKey,
        plaintext: utf8(JSON.stringify(content)),
        aad: sealedNameAad(row.tableName as "workspaces" | "projects", row.recordId, workspaceId),
        pad: "content",
      });
      const values = {
        nameBox: toBuffer(box),
        nameKeyId: epoch.memberKeyId,
        nameEpoch: epoch.epoch,
      };
      if (row.tableName === "workspaces") {
        await db.update(workspaces).set(values).where(eq(workspaces.id, row.recordId));
      } else {
        await db.update(projects).set(values).where(eq(projects.id, row.recordId));
      }
      await db.delete(e2eeLegacyCustody).where(eq(e2eeLegacyCustody.id, row.id));
      released += 1;
    } catch {
      // Keep the sidecar: a later epoch (or operator retry) can release it then.
    }
  }
  return released;
}
