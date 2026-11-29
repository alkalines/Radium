import { and, eq } from "drizzle-orm";

import { newId } from "../db/id";
import { secretEvents, secrets } from "../db/schema/secrets";
import type { Database } from "../ports/types";
import { decryptSecret, encryptSecret } from "./envelope";
import { SecretStoreError } from "./errors";
import type { SecretKeyring } from "./keys";
import type { SecretMetadata, SecretNamespace } from "./namespaces";

/** Identifies one secret. */
export type SecretRef = { namespace: SecretNamespace; name: string };

/** Result of {@link SecretStore.get}; `not_found` and `key_unavailable` are expected outcomes, not errors. */
export type SecretReadResult =
  | { ok: true; value: string; metadata: SecretMetadata | undefined; updatedAt: Date }
  | { ok: false; reason: "not_found" | "key_unavailable" };

/** Plaintext size limit, as in the component. */
const MAX_VALUE_BYTES = 64 * 1024;

function assertValidName(name: string): void {
  if (name.trim() === "")
    throw new SecretStoreError("invalid_argument", "Secret name must not be empty.");
}

/**
 * Encrypted credential storage with the `convex-secret-store` semantics Radium relies on: upsert by
 * `(namespace, name)`, metadata kept beside the ciphertext, an audit event per write. Expiry, listing
 * and event queries are not ported because Radium never used them.
 *
 * Every method takes the Drizzle handle to run on, so callers can include Secret Store writes in
 * their own transaction (a transaction is a `Database`); each write is atomic with its audit event.
 */
export class SecretStore {
  constructor(private readonly keyring: SecretKeyring) {}

  /**
   * Encrypts `value` under the active KEK and upserts it. On overwrite, omitted `metadata` is
   * preserved and `null` clears it. Records a `created` or `updated` event.
   */
  async put(
    db: Database,
    args: SecretRef & { value: string; metadata?: SecretMetadata | null },
  ): Promise<{ secretId: string; isNew: boolean; createdAt: Date; updatedAt: Date }> {
    assertValidName(args.name);
    if (new TextEncoder().encode(args.value).byteLength > MAX_VALUE_BYTES) {
      throw new SecretStoreError(
        "value_too_large",
        `Secret value exceeds the ${MAX_VALUE_BYTES}-byte limit.`,
      );
    }

    const envelope = await encryptSecret(this.keyring, args, args.value);
    const id = newId();
    const now = new Date();

    return await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(secrets)
        .values({
          id,
          namespace: args.namespace,
          name: args.name,
          ...envelope,
          metadata: args.metadata ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [secrets.namespace, secrets.name],
          set: {
            ...envelope,
            updatedAt: now,
            ...(args.metadata !== undefined && { metadata: args.metadata }),
          },
        })
        .returning({ id: secrets.id, createdAt: secrets.createdAt });
      // The upsert always returns its row; on conflict it keeps the existing id.
      const secret = row!;
      const isNew = secret.id === id;
      await tx.insert(secretEvents).values({
        id: newId(),
        secretId: secret.id,
        namespace: args.namespace,
        name: args.name,
        type: isNew ? "created" : "updated",
      });
      return { secretId: secret.id, isNew, createdAt: secret.createdAt, updatedAt: now };
    });
  }

  /**
   * Loads and decrypts a secret. Returns `key_unavailable` when its KEK version is not configured;
   * throws `SecretStoreError("decryption_failed")` when the stored envelope does not authenticate.
   */
  async get(db: Database, ref: SecretRef): Promise<SecretReadResult> {
    assertValidName(ref.name);
    const [row] = await db
      .select()
      .from(secrets)
      .where(and(eq(secrets.namespace, ref.namespace), eq(secrets.name, ref.name)))
      .limit(1);
    if (!row) return { ok: false, reason: "not_found" };
    if (!this.keyring.has(row.keyVersion)) return { ok: false, reason: "key_unavailable" };

    const value = await decryptSecret(this.keyring, row, row);
    return { ok: true, value, metadata: row.metadata ?? undefined, updatedAt: row.updatedAt };
  }

  /** Deletes a secret and records a `deleted` event. Returns `removed: false` when it does not exist. */
  async remove(db: Database, ref: SecretRef): Promise<{ removed: boolean }> {
    assertValidName(ref.name);
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .delete(secrets)
        .where(and(eq(secrets.namespace, ref.namespace), eq(secrets.name, ref.name)))
        .returning({ id: secrets.id });
      if (!row) return { removed: false };
      await tx.insert(secretEvents).values({
        id: newId(),
        secretId: row.id,
        namespace: ref.namespace,
        name: ref.name,
        type: "deleted",
        metadata: { reason: "removed" },
      });
      return { removed: true };
    });
  }
}
