import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { user, verification } from "platform/db/schema/auth";
import {
  chats,
  e2eeCapsules,
  e2eeChatKeys,
  e2eeChatKeyWraps,
  chatMessages,
} from "platform/db/schema/chats";
import { e2eeLegacyCustody } from "platform/db/schema/e2ee";
import { toBuffer } from "platform/db/bytes";
import { openCustodyBox, releaseNameCustody } from "platform/e2ee/custody";
import { sealedNameAad } from "contracts/workspaces/names";
import { releaseChatCustody } from "chatroom/chats/custody";
import {
  decodeCapsule,
  generateEncryptionKeyPair,
  openBox,
  openCapsule,
  openWithCapsule,
} from "radium-crypto";
import { files } from "platform/db/schema/files";
import { authors, models } from "gateway/db/schema/gateway";
import { logEvents } from "platform/db/schema/logging";
import { secretEvents, secrets } from "platform/db/schema/secrets";
import {
  telemetryBlobs,
  telemetryNodes,
  telemetryRequests,
  telemetryToolsetTools,
} from "observability/db/schema/telemetry";
import { workspaces } from "platform/db/schema/workspaces";
import { projectFolders, workers } from "platform/db/schema/workers";
import { createBlobs, type Blobs } from "platform/ports/blobs";
import type { Database } from "platform/ports/types";
import { migrateTestDatabase } from "../test/database";
import { testEnv } from "../test/services";
import { loadSecretKeyring, parseKeyEntries } from "platform/secrets/keys";
import type { SecretNamespace } from "platform/secrets/namespaces";
import { SecretStore } from "platform/secrets/store";
import { ImportRefusedError, buildReport, planImport, runImport } from "./run";
import {
  buildConvexExport,
  secretFixturePlaintexts,
  secretFixtureRows,
  validStorage,
  validTables,
} from "./test-fixture";

const client = new SQL(testEnv.DATABASE_URL);
const db: Database = drizzle({ client });
const blobs = createBlobs(testEnv);

beforeAll(migrateTestDatabase);
afterAll(async () => {
  // The fixture's users cascade almost everything; the rest is deleted by id.
  const planned = planImport(buildConvexExport(validTables(), validStorage()), () => true);
  const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);
  await db.delete(logEvents).where(inArray(logEvents.id, ids(planned.plan.logEvents)));
  await db.delete(secretEvents).where(inArray(secretEvents.id, ids(planned.plan.secretEvents)));
  await db.delete(secrets).where(inArray(secrets.id, ids(planned.plan.secrets)));
  await db.delete(verification).where(inArray(verification.id, ids(planned.plan.verifications)));
  // Telemetry blob/node references are NO ACTION by design: remove referrers child-first.
  await db
    .delete(telemetryRequests)
    .where(inArray(telemetryRequests.id, ids(planned.plan.telemetryRequests)));
  await db.delete(telemetryToolsetTools).where(
    inArray(
      telemetryToolsetTools.toolsetId,
      planned.plan.telemetryToolsetTools.map((row) => row.toolsetId),
    ),
  );
  await db
    .delete(telemetryNodes)
    .where(inArray(telemetryNodes.id, [...ids(planned.plan.telemetryNodes)].reverse()));
  await db.delete(user).where(inArray(user.id, ids(planned.plan.users)));
  await db.delete(models).where(inArray(models.id, ids(planned.plan.models)));
  await db.delete(authors).where(inArray(authors.id, ids(planned.plan.authors)));
  await blobs.removeItem("storagefile1").catch(() => {});
  await client.close();
});

describe("convex importer", () => {
  test("a failed import removes only the blobs it created, never pre-existing ones", async () => {
    const fixtureKeys = secretFixtureRows().keys;
    const keyring = await loadSecretKeyring(fixtureKeys);
    const versions = new Set(parseKeyEntries(fixtureKeys).map((entry) => entry.version));
    const planned = planImport(buildConvexExport(validTables(), validStorage()), (version) =>
      versions.has(version),
    );
    expect(planned.issues).toEqual([]);
    // storagefile1 already exists in the target store; fresh-blob is new; boom-blob fails.
    planned.plan.blobsToWrite.push(
      { id: "fresh-blob", bytes: new Uint8Array([1]) },
      { id: "boom-blob", bytes: new Uint8Array([2]) },
    );
    const stored = new Map<string, Uint8Array>([["storagefile1", new Uint8Array([9, 9])]]);
    const fakeBlobs = {
      hasItem: async (key: string) => stored.has(key),
      setItemRaw: async (key: string, bytes: Uint8Array) => {
        if (key === "boom-blob") throw new Error("disk full");
        stored.set(key, bytes);
      },
      removeItem: async (key: string) => {
        stored.delete(key);
      },
      getItemRaw: async (key: string) => stored.get(key) ?? null,
    } as unknown as Blobs;

    await expect(
      runImport(planned, {
        db,
        blobs: fakeBlobs,
        allowNonempty: true,
        secretStore: new SecretStore(keyring),
      }),
    ).rejects.toThrow("disk full");
    // The pre-existing blob survives (overwritten, not deleted); the newly created one is gone.
    expect(stored.has("storagefile1")).toBe(true);
    expect(stored.has("fresh-blob")).toBe(false);
    expect(stored.has("boom-blob")).toBe(false);
  });

  test("custody-seals legacy plaintext at import and releases it on key creation", async () => {
    const tables = structuredClone(validTables());
    const workspace = tables.workspaces![0]!;
    delete workspace.legacyContent;
    workspace.name = "Custom WS";
    const chat = tables.aisdk_chats![0]!;
    delete chat.sealedTitle;
    chat.title = "Plain title";
    chat.messages_queue = {
      text: "queued prompt",
      files: [],
      model: "openai/gpt-test",
      webSearch: false,
    };
    const message = tables.chat_messages![0]!;
    delete message.sealed;
    // Older clients wrote plaintext rows without a message id; release synthesizes it.
    message.message = {
      id: "",
      role: "user",
      parts: [{ type: "text", text: "hello custody" }],
    };
    tables.e2ee_capsules = [];
    tables.e2ee_chat_keys = [];
    tables.e2ee_chat_key_wraps = [];

    const fixtureKeys = secretFixtureRows().keys;
    const keyring = await loadSecretKeyring(fixtureKeys);
    const versions = new Set(parseKeyEntries(fixtureKeys).map((entry) => entry.version));
    const planned = planImport(buildConvexExport(tables, validStorage()), (version) =>
      versions.has(version),
    );
    expect(planned.issues).toEqual([]);
    expect(planned.plan.custodyPayloads.map((row) => row.tableName).sort()).toEqual([
      "aisdk_chats",
      "chat_messages",
      "workspaces",
    ]);

    const store = new SecretStore(keyring);
    try {
      await runImport(planned, { db, blobs, allowNonempty: true, secretStore: store });

      // Plaintext never landed: three custody sidecars, and the seed was created for them.
      const sidecars = await db
        .select()
        .from(e2eeLegacyCustody)
        .where(eq(e2eeLegacyCustody.workspaceId, "ws1"));
      expect(sidecars.map((row) => row.tableName).sort()).toEqual([
        "aisdk_chats",
        "chat_messages",
        "workspaces",
      ]);
      const messageSidecar = sidecars.find((row) => row.tableName === "chat_messages")!;
      const plaintext = await openCustodyBox(store, db, {
        table: "chat_messages",
        record: messageSidecar.recordId,
        workspace: "ws1",
        box: messageSidecar.box,
      });
      expect(new TextDecoder().decode(plaintext)).toContain("hello custody");

      // The chat's first key epoch arrives: custody releases to native sealed fields.
      const pair = await generateEncryptionKeyPair();
      await db.insert(e2eeChatKeys).values({
        id: "custody-key-row",
        chatId: "chat1",
        epoch: 1,
        keyId: "custody-chat-key",
        suite: 1,
        publicKey: toBuffer(pair.publicKey),
        signerUserId: null,
        signerKeyId: null,
        signature: null,
        bindingSignature: null,
        bindingMembers: ["userowner"],
        createdAt: new Date(),
      });
      await db.insert(e2eeChatKeyWraps).values({
        id: "custody-wrap",
        chatId: "chat1",
        workspaceId: "ws1",
        chatEpoch: 1,
        recipient: "identity",
        userId: "userowner",
        workspaceEpoch: null,
        recipientKeyId: "owner-key-1",
        sealed: toBuffer(new Uint8Array([1, 2, 3])),
      });
      const [importedChat] = await db.select().from(chats).where(eq(chats.id, "chat1"));
      const released = await releaseChatCustody(store, db, {
        id: "chat1",
        workspaceId: "ws1",
        e2eeId: importedChat!.e2eeId,
        keyEpoch: 1,
      });
      expect(released).toBe(2);

      const remaining = await db
        .select()
        .from(e2eeLegacyCustody)
        .where(eq(e2eeLegacyCustody.workspaceId, "ws1"));
      expect(remaining.map((row) => row.tableName)).toEqual(["workspaces"]);

      const [releasedChat] = await db.select().from(chats).where(eq(chats.id, "chat1"));
      expect(releasedChat?.sealedTitle).not.toBeNull();
      expect(releasedChat?.sealedQueue).not.toBeNull();
      const [releasedMessage] = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.chatId, "chat1"));
      expect(releasedMessage?.messageId).toBe("message1");
      const [capsule] = await db
        .select()
        .from(e2eeCapsules)
        .where(eq(e2eeCapsules.chatId, "chat1"));
      const capsuleKey = await openCapsule({
        seed: pair.seed,
        capsule: decodeCapsule(capsule!.capsule),
        aad: {
          workspace: "ws1",
          table: "e2ee_capsules",
          parent: importedChat!.e2eeId,
          record: "1",
          field: "capsule",
        },
      });
      const opened = await openWithCapsule({
        capsuleKey,
        envelope: releasedMessage!.envelope,
        aad: {
          workspace: "ws1",
          table: "chat_messages",
          parent: importedChat!.e2eeId,
          record: "message1",
          field: "message",
        },
      });
      expect(new TextDecoder().decode(opened)).toContain("hello custody");
      pair.seed.fill(0);

      // Name custody releases under a new workspace member key to a native name box.
      const memberPair = await generateEncryptionKeyPair();
      const releasedNames = await releaseNameCustody(store, db, "ws1", {
        epoch: 1,
        memberKeyId: "member-key-1",
        memberPublicKey: memberPair.publicKey,
      });
      expect(releasedNames).toBe(1);
      const [namedWorkspace] = await db.select().from(workspaces).where(eq(workspaces.id, "ws1"));
      expect(namedWorkspace?.nameKeyId).toBe("member-key-1");
      const namePlaintext = await openBox({
        seed: memberPair.seed,
        box: namedWorkspace!.nameBox!,
        aad: sealedNameAad("workspaces", "ws1", "ws1"),
        pad: "content",
      });
      expect(JSON.parse(new TextDecoder().decode(namePlaintext)).name).toBe("Custom WS");
      memberPair.seed.fill(0);
    } finally {
      const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);
      await db.delete(logEvents).where(inArray(logEvents.id, ids(planned.plan.logEvents)));
      await db.delete(secretEvents).where(inArray(secretEvents.id, ids(planned.plan.secretEvents)));
      await db.delete(secrets).where(inArray(secrets.id, ids(planned.plan.secrets)));
      await db
        .delete(verification)
        .where(inArray(verification.id, ids(planned.plan.verifications)));
      await db
        .delete(telemetryRequests)
        .where(inArray(telemetryRequests.id, ids(planned.plan.telemetryRequests)));
      await db.delete(telemetryToolsetTools).where(
        inArray(
          telemetryToolsetTools.toolsetId,
          planned.plan.telemetryToolsetTools.map((row) => row.toolsetId),
        ),
      );
      await db
        .delete(telemetryNodes)
        .where(inArray(telemetryNodes.id, [...ids(planned.plan.telemetryNodes)].reverse()));
      await db.delete(user).where(inArray(user.id, ids(planned.plan.users)));
      await db.delete(models).where(inArray(models.id, ids(planned.plan.models)));
      await db.delete(authors).where(inArray(authors.id, ids(planned.plan.authors)));
      await db.delete(secrets).where(eq(secrets.namespace, "e2ee:custody"));
      await blobs.removeItem("storagefile1").catch(() => {});
    }
  });

  test("imports the fixture export end to end", async () => {
    const fixtureKeys = secretFixtureRows().keys;
    const keyring = await loadSecretKeyring(fixtureKeys);
    const versions = new Set(parseKeyEntries(fixtureKeys).map((entry) => entry.version));
    const planned = planImport(buildConvexExport(validTables(), validStorage()), (version) =>
      versions.has(version),
    );
    expect(planned.issues).toEqual([]);

    const report = await runImport(planned, {
      db,
      blobs,
      allowNonempty: true,
      secretStore: new SecretStore(keyring),
    });
    expect(report.tables["aisdk_chats"]).toEqual({ exported: 1, imported: 1 });
    expect(report.tables.chat_files).toEqual({ exported: 1, imported: 1 });
    expect(report.skipped.balances).toBe(1);
    expect(report.skipped.acp_sessions).toBe(1);
    expect(report.blobsWritten).toBe(1);

    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, "ws1"));
    expect(workspace?.nameKeyId).toBe("member-key-1");
    expect([...(workspace?.nameBox ?? [])]).toEqual([1, 2, 3, 4]);

    const [worker] = await db.select().from(workers).where(eq(workers.id, "oldworker"));
    expect(worker?.thumbprint).toBe("thumb-oldworker");
    expect(worker?.gatewayKeyId).toBe("workerkey1");
    const folders = await db
      .select()
      .from(projectFolders)
      .where(eq(projectFolders.projectId, "proj1"));
    expect(folders).toEqual([
      { projectId: "proj1", workerId: "oldworker", directory: "/tmp/proj", isDefault: true },
    ]);

    const [chat] = await db.select().from(chats).where(eq(chats.id, "chat1"));
    expect(chat?.e2eeId).toBe("chat-e2ee-1");
    expect(chat?.workerId).toBe("oldworker");
    expect(chat?.workerDirectory).toBe("/tmp/proj");
    expect(chat?.workerGrant?.signerKeyId).toBe("owner-key-1");

    // The storage-backed telemetry envelope landed in the bytea column.
    const [blob] = await db.select().from(telemetryBlobs).where(eq(telemetryBlobs.id, "blob2"));
    expect([...(blob?.sealedEnvelope ?? [])]).toEqual([9, 9, 9, 9]);

    // The attachment blob is readable under its Convex storage id.
    const [file] = await db.select().from(files).where(eq(files.id, "storagefile1"));
    expect(file?.size).toBe(8);
    const stored = await blobs.getItemRaw("storagefile1");
    expect(stored).not.toBeNull();

    // Imported Secret Store rows decrypt to the fixture plaintexts under the fixture keys.
    const store = new SecretStore(keyring);
    const first = secretFixtureRows().rows[0]!;
    const read = await store.get(db, {
      namespace: first.namespace as SecretNamespace,
      name: first.name as string,
    });
    expect(read).toMatchObject({ ok: true, value: secretFixturePlaintexts()[0] });

    // A second import of the same export refuses on collisions and on strict emptiness.
    await expect(runImport(planned, { db, blobs, allowNonempty: true })).rejects.toBeInstanceOf(
      ImportRefusedError,
    );
    await expect(runImport(planned, { db, blobs })).rejects.toBeInstanceOf(ImportRefusedError);
  });

  test("reports unknown tables without importing them", () => {
    const tables = validTables();
    tables.future_table = [{ _id: "x1", _creationTime: 1764200000, data: 1 }];
    const planned = planImport(buildConvexExport(tables, validStorage()), () => true);
    expect(planned.issues).toEqual([]);
    expect(buildReport(planned).unknown.future_table).toBe(1);
  });
});
