import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { jobs } from "platform/db/schema/jobs";
import {
  telemetryBlobs,
  telemetryNodes,
  telemetryRequests,
  telemetrySessions,
  telemetryToolsetTools,
} from "observability/db/schema/telemetry";
import type { Database } from "platform/ports/types";
import { createTestContext, getTestServices } from "../test/auth";
import { createKeyedChat, type KeyedTeam, keyedTeam } from "../test/chats";
import {
  insertBlob,
  insertChain,
  insertRequest,
  insertSession,
  insertToolset,
} from "../test/telemetry";
import {
  collectGarbage,
  enqueueGcForAllWorkspaces,
  TELEMETRY_GC_JOB,
  telemetryGcPayloadSchema,
} from "observability/telemetry/gc";
import { pruneExpired } from "observability/telemetry/retention";

const DAY = 86_400_000;
const NOW = new Date();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

let db: Database;
let team: KeyedTeam;

beforeAll(async () => {
  db = (await getTestServices()).ports.db;
  await createTestContext();
  team = await keyedTeam();
});

afterAll(async () => {
  await db.delete(jobs).where(eq(jobs.type, TELEMETRY_GC_JOB));
});

async function freshWorkspace(retentionDays?: number) {
  const { id } = await team.owner.caller.workspaces.create();
  if (retentionDays !== undefined) {
    await team.owner.caller.telemetry.setSettings({
      workspace: id,
      enabled: true,
      recordInputs: false,
      recordOutputs: false,
      retentionDays,
    });
  }
  return id;
}

async function ids(
  db: Database,
  table: typeof telemetryNodes | typeof telemetryBlobs,
  workspace: string,
) {
  const rows = await db
    .select({ id: table.id })
    .from(table)
    .where(eq(table.workspaceId, workspace));
  return new Set(rows.map((row) => row.id));
}

describe("pruneExpired", () => {
  test("deletes only requests past each workspace's retention, then their empty sessions", async () => {
    const withRetention = await freshWorkspace(30);
    const forever = await freshWorkspace();
    const oldSession = await insertSession(db, withRetention, { startedAt: daysAgo(50) });
    const mixedSession = await insertSession(db, withRetention, { startedAt: daysAgo(50) });
    const youngSession = await insertSession(db, withRetention, { startedAt: daysAgo(5) });
    const oldInOld = await insertRequest(db, withRetention, {
      sessionId: oldSession,
      startedAt: daysAgo(40),
    });
    const oldInMixed = await insertRequest(db, withRetention, {
      sessionId: mixedSession,
      startedAt: daysAgo(31),
    });
    const youngInMixed = await insertRequest(db, withRetention, {
      sessionId: mixedSession,
      startedAt: daysAgo(29),
    });
    const youngRequest = await insertRequest(db, withRetention, {
      sessionId: youngSession,
      startedAt: daysAgo(1),
    });
    const foreverOld = await insertRequest(db, forever, { startedAt: daysAgo(900) });
    const foreverSession = await insertSession(db, forever, { startedAt: daysAgo(900) });

    const result = await pruneExpired(db, NOW);
    expect(result.workspaces).toContain(withRetention);
    expect(result.workspaces).not.toContain(forever);

    const left = await db
      .select({ id: telemetryRequests.id })
      .from(telemetryRequests)
      .where(inArray(telemetryRequests.workspaceId, [withRetention, forever]));
    expect(new Set(left.map((row) => row.id))).toEqual(
      new Set([youngInMixed, youngRequest, foreverOld]),
    );
    expect(left.map((row) => row.id)).not.toContain(oldInOld);
    expect(left.map((row) => row.id)).not.toContain(oldInMixed);

    const sessions = await db
      .select({ id: telemetrySessions.id })
      .from(telemetrySessions)
      .where(inArray(telemetrySessions.workspaceId, [withRetention, forever]));
    // The session past the cutoff that emptied is gone; one that still has a request stays.
    expect(new Set(sessions.map((row) => row.id))).toEqual(
      new Set([mixedSession, youngSession, foreverSession]),
    );
  });

  test("queues one collection for the workspace it freed", async () => {
    const workspace = await freshWorkspace(7);
    await insertRequest(db, workspace, { startedAt: daysAgo(10) });
    await insertRequest(db, workspace, { startedAt: daysAgo(11) });
    await pruneExpired(db, NOW);
    await pruneExpired(db, NOW);
    const queued = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, TELEMETRY_GC_JOB), eq(jobs.state, "queued")));
    expect(
      queued.filter((job) => (job.payload as { workspaceId: string }).workspaceId === workspace),
    ).toHaveLength(1);
  });
});

describe("collectGarbage", () => {
  test("removes exactly the unreferenced nodes, blobs and toolset members; shared prefixes stay", async () => {
    const workspace = await freshWorkspace();
    // Two requests share the first three messages; the second adds its own tail.
    const shared = await insertChain(db, workspace, 3);
    const tailA = await insertChain(db, workspace, 2, {
      parentId: shared.nodeIds[2],
      parentDepth: 3,
    });
    const tailB = await insertChain(db, workspace, 2, {
      parentId: shared.nodeIds[2],
      parentDepth: 3,
    });
    const answerA = await insertChain(db, workspace, 1, {
      parentId: tailA.nodeIds[1],
      parentDepth: 5,
    });

    const system = await insertBlob(db, workspace, { kind: "system" });
    const params = await insertBlob(db, workspace, { kind: "params" });
    const headers = await insertBlob(db, workspace, { kind: "headers" });
    const sharedTools = await insertToolset(db, workspace, 2);
    const onlyB = await insertToolset(db, workspace, [
      sharedTools.toolIds[0]!,
      await insertBlob(db, workspace, { kind: "tool" }),
    ]);
    const orphan = await insertBlob(db, workspace);

    const requestA = await insertRequest(db, workspace, {
      inputNodeId: tailA.nodeIds[1],
      outputNodeId: answerA.nodeIds[0],
      systemBlobId: system,
      toolsetBlobId: sharedTools.toolsetId,
      paramsBlobId: params,
    });
    const requestB = await insertRequest(db, workspace, {
      inputNodeId: tailB.nodeIds[1],
      systemBlobId: system,
      toolsetBlobId: onlyB.toolsetId,
      headersBlobId: headers,
    });

    // Nothing but the orphan blob is garbage while both requests exist.
    expect(await collectGarbage(db, workspace)).toEqual({ nodes: 0, blobs: 1 });
    expect((await ids(db, telemetryBlobs, workspace)).has(orphan)).toBe(false);

    // Dropping B frees its tail, its headers and its toolset, but not the shared prefix, the shared
    // system prompt or the tool B shared with A's toolset.
    await db.delete(telemetryRequests).where(eq(telemetryRequests.id, requestB));
    const freedBlobs = [...tailB.blobIds, headers, onlyB.toolsetId, onlyB.toolIds[1]!];
    const collected = await collectGarbage(db, workspace);
    expect(collected).toEqual({ nodes: 2, blobs: freedBlobs.length });

    const nodes = await ids(db, telemetryNodes, workspace);
    expect(nodes).toEqual(new Set([...shared.nodeIds, ...tailA.nodeIds, ...answerA.nodeIds]));
    const blobs = await ids(db, telemetryBlobs, workspace);
    for (const gone of freedBlobs) expect(blobs.has(gone)).toBe(false);
    expect(blobs).toEqual(
      new Set([
        ...shared.blobIds,
        ...tailA.blobIds,
        ...answerA.blobIds,
        system,
        params,
        sharedTools.toolsetId,
        ...sharedTools.toolIds,
      ]),
    );
    const members = await db
      .select()
      .from(telemetryToolsetTools)
      .where(inArray(telemetryToolsetTools.toolsetId, [sharedTools.toolsetId, onlyB.toolsetId]));
    expect(members.map((row) => row.toolsetId)).toEqual([
      sharedTools.toolsetId,
      sharedTools.toolsetId,
    ]);

    // Idempotent, and the last request takes everything with it.
    expect(await collectGarbage(db, workspace)).toEqual({ nodes: 0, blobs: 0 });
    await db.delete(telemetryRequests).where(eq(telemetryRequests.id, requestA));
    await collectGarbage(db, workspace);
    expect((await ids(db, telemetryNodes, workspace)).size).toBe(0);
    expect((await ids(db, telemetryBlobs, workspace)).size).toBe(0);
  });

  test("an output node keeps its input chain alive, a collected branch never its siblings'", async () => {
    const workspace = await freshWorkspace();
    const chain = await insertChain(db, workspace, 4);
    const branch = await insertChain(db, workspace, 1, {
      parentId: chain.nodeIds[1],
      parentDepth: 2,
    });
    const keep = await insertRequest(db, workspace, { inputNodeId: chain.nodeIds[3] });
    const drop = await insertRequest(db, workspace, { inputNodeId: branch.nodeIds[0] });
    await db.delete(telemetryRequests).where(eq(telemetryRequests.id, drop));

    await collectGarbage(db, workspace);
    expect(await ids(db, telemetryNodes, workspace)).toEqual(new Set(chain.nodeIds));
    expect(keep).toBeTruthy();
  });

  test("collection is scoped to its workspace", async () => {
    const a = await freshWorkspace();
    const b = await freshWorkspace();
    const orphanA = await insertBlob(db, a);
    const orphanB = await insertBlob(db, b);
    await collectGarbage(db, a);
    expect((await ids(db, telemetryBlobs, a)).has(orphanA)).toBe(false);
    expect((await ids(db, telemetryBlobs, b)).has(orphanB)).toBe(true);
    await collectGarbage(db, b);
  });
});

describe("end to end", () => {
  /**
   * Runs the queued collections as the worker's handler does (it only calls `collectGarbage` with
   * the payload's workspace, over the process ports, which are not the test database).
   */
  async function drainCollections() {
    const queued = await db
      .delete(jobs)
      .where(and(eq(jobs.type, TELEMETRY_GC_JOB), eq(jobs.state, "queued")))
      .returning({ payload: jobs.payload });
    for (const { payload } of queued) {
      await collectGarbage(db, telemetryGcPayloadSchema.parse(payload).workspaceId);
    }
  }

  test("deleting a chat, then the collection job, leaves no orphans", async () => {
    const { owner, workspace } = team;
    const chat = await createKeyedChat(team, owner, "workspace");
    const keepChat = await createKeyedChat(team, owner, "workspace");

    const shared = await insertChain(db, workspace, 2);
    const own = await insertChain(db, workspace, 2, {
      parentId: shared.nodeIds[1],
      parentDepth: 2,
    });
    const keepOwn = await insertChain(db, workspace, 1, {
      parentId: shared.nodeIds[1],
      parentDepth: 2,
    });
    const tools = await insertToolset(db, workspace, 2);
    const system = await insertBlob(db, workspace, { kind: "system" });
    const session = await insertSession(db, workspace, { chatId: chat.id });
    await insertRequest(db, workspace, {
      chatId: chat.id,
      sessionId: session,
      inputNodeId: own.nodeIds[1],
      toolsetBlobId: tools.toolsetId,
      systemBlobId: system,
    });
    const keeper = await insertRequest(db, workspace, {
      chatId: keepChat.id,
      inputNodeId: keepOwn.nodeIds[0],
    });

    await owner.caller.chats.delete({ chatId: chat.id });

    const gone = await db
      .select({ id: telemetrySessions.id })
      .from(telemetrySessions)
      .where(eq(telemetrySessions.id, session));
    expect(gone).toEqual([]);
    const queued = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, TELEMETRY_GC_JOB), eq(jobs.state, "queued")));
    expect(
      queued.filter((job) => (job.payload as { workspaceId: string }).workspaceId === workspace),
    ).toHaveLength(1);

    await drainCollections();

    const nodes = await ids(db, telemetryNodes, workspace);
    for (const node of own.nodeIds) expect(nodes.has(node)).toBe(false);
    // What the surviving request still reaches stays.
    for (const node of [...shared.nodeIds, ...keepOwn.nodeIds]) expect(nodes.has(node)).toBe(true);
    const blobs = await ids(db, telemetryBlobs, workspace);
    for (const blob of [...own.blobIds, tools.toolsetId, ...tools.toolIds, system]) {
      expect(blobs.has(blob)).toBe(false);
    }
    for (const blob of [...shared.blobIds, ...keepOwn.blobIds]) expect(blobs.has(blob)).toBe(true);
    const members = await db
      .select()
      .from(telemetryToolsetTools)
      .where(eq(telemetryToolsetTools.toolsetId, tools.toolsetId));
    expect(members).toEqual([]);
    expect(keeper).toBeTruthy();
  });

  test("deleting a chat without telemetry queues nothing", async () => {
    const before = await db.select().from(jobs).where(eq(jobs.type, TELEMETRY_GC_JOB));
    const chat = await createKeyedChat(team, team.owner, "workspace");
    await team.owner.caller.chats.delete({ chatId: chat.id });
    const after = await db.select().from(jobs).where(eq(jobs.type, TELEMETRY_GC_JOB));
    expect(after.length).toBe(before.length);
  });

  test("deleting a session through the router frees its content after the job", async () => {
    const workspace = await freshWorkspace();
    const session = await insertSession(db, workspace);
    const chain = await insertChain(db, workspace, 2);
    await insertRequest(db, workspace, { sessionId: session, inputNodeId: chain.nodeIds[1] });
    await insertRequest(db, workspace, { sessionId: session, inputNodeId: chain.nodeIds[0] });

    await team.owner.caller.telemetry.deleteSession({ workspace, session });
    await drainCollections();
    expect((await ids(db, telemetryNodes, workspace)).size).toBe(0);
    expect((await ids(db, telemetryBlobs, workspace)).size).toBe(0);
  });

  test("the daily sweep queues a collection for every workspace holding blobs", async () => {
    const withBlobs = await freshWorkspace();
    const without = await freshWorkspace();
    await insertBlob(db, withBlobs);
    await db.delete(jobs).where(eq(jobs.type, TELEMETRY_GC_JOB));
    await enqueueGcForAllWorkspaces(db);
    const queued = (await db.select().from(jobs).where(eq(jobs.type, TELEMETRY_GC_JOB))).map(
      (job) => (job.payload as { workspaceId: string }).workspaceId,
    );
    expect(queued).toContain(withBlobs);
    expect(queued).not.toContain(without);
    await drainCollections();
    expect((await ids(db, telemetryBlobs, withBlobs)).size).toBe(0);
  });
});
