import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { user, verification } from "platform/db/schema/auth";
import { chats } from "platform/db/schema/chats";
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
import { createBlobs } from "platform/ports/blobs";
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

    const [chat] = await db.select().from(chats).where(eq(chats.id, "chat1"));
    expect(chat?.e2eeId).toBe("chat-e2ee-1");
    expect(chat?.workerId).toBeNull();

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
