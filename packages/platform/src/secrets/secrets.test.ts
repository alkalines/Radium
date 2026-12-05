import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { newId } from "../db/id";
import { secretEvents, secrets } from "../db/schema/secrets";
import type { Database } from "../ports/types";
import { migrateTestDatabase } from "../testkit/database";
import { testEnv } from "../testkit/services";
import { decryptSecret } from "./envelope";
import { SecretStoreError } from "./errors";
import fixture from "./fixtures/convex-secret-store-rows.json";
import { loadSecretKeyring, parseKeyEntries } from "./keys";
import {
  workspaceMcpSecretNamespace,
  workspaceProviderSecretNamespace,
  type SecretMetadata,
  type SecretNamespace,
} from "./namespaces";
import { isRotationComplete, rotateSecretKeys } from "./rotation";
import { SecretStore } from "./store";

const client = new SQL(testEnv.DATABASE_URL);
const db: Database = drizzle({ client });
const keyring = await loadSecretKeyring(testEnv.SECRET_STORE_KEYS);
const store = new SecretStore(keyring);

const TEST_KEY = testEnv.SECRET_STORE_KEYS.slice("1:".length);
const NEXT_KEY = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";

beforeAll(migrateTestDatabase);
afterAll(() => client.close());

const ROLLBACK = new Error("rollback");

/** Runs `body` in a transaction that is always rolled back, for tests that need a known table state. */
async function rolledBack(body: (tx: Database) => Promise<void>) {
  await expect(
    db.transaction(async (tx) => {
      await body(tx);
      throw ROLLBACK;
    }),
  ).rejects.toBe(ROLLBACK);
}

async function expectStoreError(promise: Promise<unknown>, code: SecretStoreError["code"]) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(SecretStoreError);
  expect((error as SecretStoreError).code).toBe(code);
  return error as SecretStoreError;
}

function eventsOf(secretId: string) {
  return db
    .select({ type: secretEvents.type, metadata: secretEvents.metadata })
    .from(secretEvents)
    .where(eq(secretEvents.secretId, secretId))
    .orderBy(secretEvents.id);
}

describe("SecretStore", () => {
  test("put/get/remove round-trip with metadata semantics and audit events", async () => {
    const ref = { namespace: workspaceProviderSecretNamespace(newId(), "openai"), name: "openai" };
    const metadata: SecretMetadata = {
      kind: "provider",
      provider: "openai",
      preview: { apiKey: "sk-…1234" },
    };

    const created = await store.put(db, { ...ref, value: "sk-secret-1234", metadata });
    expect(created.isNew).toBe(true);
    expect(await store.get(db, ref)).toMatchObject({ ok: true, value: "sk-secret-1234", metadata });

    // Omitted metadata is preserved on overwrite, and the row keeps its id.
    const updated = await store.put(db, { ...ref, value: "sk-secret-5678" });
    expect(updated).toMatchObject({ secretId: created.secretId, isNew: false });
    expect(await store.get(db, ref)).toMatchObject({ ok: true, value: "sk-secret-5678", metadata });

    // `null` clears it.
    await store.put(db, { ...ref, value: "sk-secret-5678", metadata: null });
    expect(await store.get(db, ref)).toMatchObject({ ok: true, metadata: undefined });

    const [row] = await db.select().from(secrets).where(eq(secrets.id, created.secretId));
    expect(row!.encryptedValue).not.toContain("sk-secret");
    expect(row!.keyVersion).toBe(keyring.activeVersion);

    expect(await store.remove(db, ref)).toEqual({ removed: true });
    expect(await store.remove(db, ref)).toEqual({ removed: false });
    expect(await store.get(db, ref)).toEqual({ ok: false, reason: "not_found" });
    expect((await eventsOf(created.secretId)).map((event) => event.type)).toEqual([
      "created",
      "updated",
      "updated",
      "deleted",
    ]);
  });

  test("put works inside a caller's transaction and rolls back with it", async () => {
    const ref = { namespace: workspaceMcpSecretNamespace(newId(), "server"), name: "bearer" };
    await rolledBack(async (tx) => {
      await store.put(tx, { ...ref, value: "token" });
      expect(await store.get(tx, ref)).toMatchObject({ ok: true, value: "token" });
    });
    expect(await store.get(db, ref)).toEqual({ ok: false, reason: "not_found" });
  });

  test("rejects empty names and oversized values", async () => {
    const namespace = workspaceProviderSecretNamespace(newId(), "openai");
    await expectStoreError(store.put(db, { namespace, name: " ", value: "x" }), "invalid_argument");
    await expectStoreError(
      store.put(db, { namespace, name: "big", value: "x".repeat(64 * 1024 + 1) }),
      "value_too_large",
    );
  });
});

describe("Convex compatibility", () => {
  test("decrypts rows written by convex-secret-store 0.2.0 (static fixture)", async () => {
    const fixtureKeyring = await loadSecretKeyring(fixture.keys);
    const fixtureStore = new SecretStore(fixtureKeyring);

    await rolledBack(async (tx) => {
      await tx.delete(secrets).where(
        sql`(${secrets.namespace}, ${secrets.name}) in (${sql.join(
          fixture.rows.map(({ row }) => sql`(${row.namespace}, ${row.name})`),
          sql`, `,
        )})`,
      );
      // The importer's column mapping (Convex field → column), applied verbatim.
      await tx.insert(secrets).values(
        fixture.rows.map(({ row }) => ({
          id: newId(),
          namespace: row.namespace,
          name: row.name,
          encryptedValue: row.encryptedValue,
          iv: row.iv,
          wrappedDek: row.wrappedDEK,
          dekIv: row.dekIv,
          keyVersion: row.keyVersion,
          metadata: (row.metadata as SecretMetadata | undefined) ?? null,
          updatedAt: new Date(row.updatedAt),
        })),
      );

      for (const { row, plaintext } of fixture.rows) {
        const ref = { namespace: row.namespace as SecretNamespace, name: row.name };
        expect(await fixtureStore.get(tx, ref)).toMatchObject({
          ok: true,
          value: plaintext,
          metadata: row.metadata,
        });
      }
    });
  });
});

describe("AAD binding", () => {
  test("an envelope moved to another namespace or name fails closed", async () => {
    const workspace = newId();
    const source = {
      namespace: workspaceProviderSecretNamespace(workspace, "openai"),
      name: "openai",
    };
    const target = {
      namespace: workspaceProviderSecretNamespace(workspace, "anthropic"),
      name: "openai",
    };
    await store.put(db, { ...source, value: "source-secret" });
    await store.put(db, { ...target, value: "target-secret" });

    const [stored] = await db
      .select()
      .from(secrets)
      .where(and(eq(secrets.namespace, source.namespace), eq(secrets.name, source.name)));
    const envelope = stored!;

    // Copy the source envelope onto the target row: same key, wrong namespace.
    await db
      .update(secrets)
      .set({
        encryptedValue: envelope.encryptedValue,
        iv: envelope.iv,
        wrappedDek: envelope.wrappedDek,
        dekIv: envelope.dekIv,
      })
      .where(and(eq(secrets.namespace, target.namespace), eq(secrets.name, target.name)));
    await expectStoreError(store.get(db, target), "decryption_failed");

    // Same namespace, other name.
    await expectStoreError(
      decryptSecret(keyring, { namespace: source.namespace, name: "other" }, envelope),
      "decryption_failed",
    );

    // Relabelled key version (both versions configured, so only the AAD can catch it).
    const twoKeys = await loadSecretKeyring(`1:${TEST_KEY},2:${NEXT_KEY}`);
    await expectStoreError(
      decryptSecret(twoKeys, envelope, { ...envelope, keyVersion: 2 }),
      "decryption_failed",
    );

    expect(await decryptSecret(keyring, envelope, envelope)).toBe("source-secret");
  });
});

describe("key rotation", () => {
  test("re-wraps every DEK under the newest KEK, keeps values readable and records events", async () => {
    const workspace = newId();
    const refs = ["a", "b", "c"].map((provider) => ({
      namespace: workspaceProviderSecretNamespace(workspace, provider),
      name: provider,
    }));
    const rotatedKeyring = await loadSecretKeyring(`2:${NEXT_KEY},1:${TEST_KEY}`);
    const newKeyOnly = await loadSecretKeyring(`2:${NEXT_KEY}`);

    await rolledBack(async (tx) => {
      // Rotation is table-wide: start from a known state (restored by the rollback).
      await tx.delete(secrets);
      for (const ref of refs) await store.put(tx, { ...ref, value: `value-${ref.name}` });
      const orphan = await store.put(tx, {
        namespace: workspaceProviderSecretNamespace(workspace, "orphan"),
        name: "orphan",
        value: "lost",
      });
      await tx.update(secrets).set({ keyVersion: 0 }).where(eq(secrets.id, orphan.secretId));

      const before = await tx.select().from(secrets).where(eq(secrets.name, "a"));
      expect(await isRotationComplete(tx, rotatedKeyring)).toBe(false);

      // Batch size 2 exercises the keyset cursor across batches and past the skipped row.
      const result = await rotateSecretKeys(tx, rotatedKeyring, { batchSize: 2 });
      expect(result.activeVersion).toBe(2);
      expect(result.rotated).toBe(3);
      expect(result.skipped).toEqual([
        {
          id: orphan.secretId,
          namespace: workspaceProviderSecretNamespace(workspace, "orphan"),
          name: "orphan",
          keyVersion: 0,
          reason: "key_unavailable",
        },
      ]);

      // Only the wrapped DEK changes; the value ciphertext is untouched.
      const [after] = await tx.select().from(secrets).where(eq(secrets.name, "a"));
      expect(after!.keyVersion).toBe(2);
      expect(after!.encryptedValue).toBe(before[0]!.encryptedValue);
      expect(after!.wrappedDek).not.toBe(before[0]!.wrappedDek);

      const readable = new SecretStore(newKeyOnly);
      for (const ref of refs) {
        expect(await readable.get(tx, ref)).toMatchObject({ ok: true, value: `value-${ref.name}` });
      }
      const events = await tx
        .select({ metadata: secretEvents.metadata })
        .from(secretEvents)
        .where(and(eq(secretEvents.secretId, after!.id), eq(secretEvents.type, "rotated")));
      expect(events).toEqual([{ metadata: { fromVersion: 1, toVersion: 2 } }]);

      expect(await isRotationComplete(tx, rotatedKeyring)).toBe(false);
      await tx.delete(secrets).where(eq(secrets.id, orphan.secretId));
      expect(await isRotationComplete(tx, rotatedKeyring)).toBe(true);
      expect((await rotateSecretKeys(tx, rotatedKeyring)).rotated).toBe(0);
    });
  });
});

describe("missing or invalid keys", () => {
  test("a secret under an unconfigured KEK version fails closed", async () => {
    const ref = { namespace: workspaceProviderSecretNamespace(newId(), "openai"), name: "openai" };
    await store.put(db, { ...ref, value: "v1-secret" });
    const newKeyOnly = await loadSecretKeyring(`2:${NEXT_KEY}`);

    expect(await new SecretStore(newKeyOnly).get(db, ref)).toEqual({
      ok: false,
      reason: "key_unavailable",
    });

    const [row] = await db
      .select()
      .from(secrets)
      .where(and(eq(secrets.namespace, ref.namespace), eq(secrets.name, ref.name)));
    const error = await expectStoreError(decryptSecret(newKeyOnly, row!, row!), "key_unavailable");
    expect(error.message).toContain("key version 1 is not configured in SECRET_STORE_KEYS");
  });

  test("malformed SECRET_STORE_KEYS values are rejected without echoing key material", async () => {
    for (const raw of [
      "",
      "1",
      `x:${TEST_KEY}`,
      `1:${TEST_KEY},1:${NEXT_KEY}`,
      "1:c2hvcnQ=",
      `1:${TEST_KEY.slice(0, 43)}A`,
    ]) {
      const error = await expectStoreError(loadSecretKeyring(raw), "invalid_keys");
      expect(error.message).not.toContain(TEST_KEY);
    }
    expect(parseKeyEntries(` 2:${NEXT_KEY} , 1:${TEST_KEY} `)).toEqual([
      { version: 2, value: NEXT_KEY },
      { version: 1, value: TEST_KEY },
    ]);
  });
});
