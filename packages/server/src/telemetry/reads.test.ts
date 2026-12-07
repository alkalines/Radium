import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { telemetrySettingsSchema } from "contracts/telemetry/settings";
import { and, eq } from "drizzle-orm";
import { fromBase64Url } from "radium-crypto";

import { jobs } from "platform/db/schema/jobs";
import {
  telemetryBlobs,
  telemetryRequests,
  telemetrySessions,
} from "observability/db/schema/telemetry";
import type { Database } from "platform/ports/types";
import { createTestContext, getTestServices } from "../test/auth";
import { type ChatTestUser, createKeyedChat, type KeyedTeam, keyedTeam } from "../test/chats";
import {
  insertBlob,
  insertChain,
  insertRequest,
  insertSession,
  insertToolset,
} from "../test/telemetry";
import { appRouter } from "../trpc/router";
import { TELEMETRY_GC_JOB } from "observability/telemetry/gc";

type Caller = ChatTestUser["caller"];

const NOW = Date.now();
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000);

let db: Database;
let team: KeyedTeam;
let anonymous: Caller;

/** Requests and sessions of the shared fixture workspace, by who may see them. */
const fixture = {
  open: {} as Record<string, string>,
  hidden: {} as Record<string, string>,
  sessions: {} as Record<string, string>,
};

/** A workspace of the owner without chats, for tests that need exact counts. */
async function freshWorkspace() {
  return (await team.owner.caller.workspaces.create()).id;
}

beforeAll(async () => {
  db = (await getTestServices()).ports.db;
  anonymous = appRouter.createCaller(await createTestContext());
  team = await keyedTeam();
  const { workspace: ws, owner, member, other } = team;

  const workspaceChat = await createKeyedChat(team, owner, "workspace");
  const ownerPersonal = await createKeyedChat(team, owner, "personal");
  const memberPersonal = await createKeyedChat(team, member, "personal");
  const sharedWithOwner = await createKeyedChat(team, member, "shared", [owner]);
  const sharedHidden = await createKeyedChat(team, member, "shared", [other]);

  // The hidden requests are the newest, so a page cut before filtering would come back short.
  fixture.sessions.gateway = await insertSession(db, ws, { startedAt: at(500) });
  fixture.sessions.workspace = await insertSession(db, ws, {
    chatId: workspaceChat.id,
    startedAt: at(400),
  });
  fixture.sessions.hidden = await insertSession(db, ws, {
    chatId: memberPersonal.id,
    startedAt: at(100),
    key: "hidden-parent",
  });
  fixture.sessions.hiddenChild = await insertSession(db, ws, {
    chatId: memberPersonal.id,
    startedAt: at(90),
    parentKey: "hidden-parent",
  });

  fixture.open.gateway = await insertRequest(db, ws, {
    startedAt: at(300),
    sessionId: fixture.sessions.gateway,
    model: "open/a",
  });
  fixture.open.workspace = await insertRequest(db, ws, {
    startedAt: at(290),
    chatId: workspaceChat.id,
    sessionId: fixture.sessions.workspace,
    model: "open/a",
  });
  fixture.open.ownerPersonal = await insertRequest(db, ws, {
    startedAt: at(280),
    chatId: ownerPersonal.id,
    model: "open/b",
  });
  fixture.open.sharedWithOwner = await insertRequest(db, ws, {
    startedAt: at(270),
    chatId: sharedWithOwner.id,
    model: "open/b",
  });
  fixture.hidden.memberPersonal = await insertRequest(db, ws, {
    startedAt: at(60),
    chatId: memberPersonal.id,
    sessionId: fixture.sessions.hidden,
    model: "hidden/a",
    status: "error",
  });
  fixture.hidden.memberPersonalToo = await insertRequest(db, ws, {
    startedAt: at(50),
    chatId: memberPersonal.id,
    sessionId: fixture.sessions.hidden,
    model: "hidden/a",
  });
  fixture.hidden.sharedHidden = await insertRequest(db, ws, {
    startedAt: at(40),
    chatId: sharedHidden.id,
    model: "hidden/b",
  });
  // A visible request whose lineage parent is hidden.
  fixture.open.afterHidden = await insertRequest(db, ws, {
    startedAt: at(30),
    lineageKind: "continue",
    lineageRequestId: fixture.hidden.memberPersonal,
  });
});

afterAll(async () => {
  await db.delete(jobs).where(eq(jobs.type, TELEMETRY_GC_JOB));
});

const openIds = () => new Set(Object.values(fixture.open));

describe("authorization", () => {
  const cases: Record<string, (caller: Caller, workspace: string) => Promise<unknown>> = {
    settings: (c, workspace) => c.telemetry.settings({ workspace }),
    setSettings: (c, workspace) =>
      c.telemetry.setSettings({
        workspace,
        enabled: true,
        recordInputs: true,
        recordOutputs: true,
      }),
    listRequests: (c, workspace) => c.telemetry.listRequests({ workspace }),
    getRequest: (c, workspace) =>
      c.telemetry.getRequest({ workspace, request: fixture.open.gateway! }),
    getRequestMessages: (c, workspace) =>
      c.telemetry.getRequestMessages({ workspace, request: fixture.open.gateway! }),
    listSessions: (c, workspace) => c.telemetry.listSessions({ workspace }),
    getSession: (c, workspace) =>
      c.telemetry.getSession({ workspace, session: fixture.sessions.gateway! }),
    getSummary: (c, workspace) => c.telemetry.getSummary({ workspace, since: 0 }),
    deleteRequest: (c, workspace) =>
      c.telemetry.deleteRequest({ workspace, request: fixture.open.gateway! }),
    deleteSession: (c, workspace) =>
      c.telemetry.deleteSession({ workspace, session: fixture.sessions.gateway! }),
  };

  for (const [name, call] of Object.entries(cases)) {
    test(`${name}: members are forbidden, strangers and anonymous callers are turned away`, async () => {
      await expect(call(team.member.caller, team.workspace)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(call(team.other.caller, team.workspace)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(call(team.stranger.caller, team.workspace)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(call(anonymous, team.workspace)).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
    });
  }

  test("rejected deletes leave the rows in place", async () => {
    const rows = await db
      .select({ id: telemetryRequests.id })
      .from(telemetryRequests)
      .where(eq(telemetryRequests.id, fixture.open.gateway!));
    expect(rows).toHaveLength(1);
    const sessions = await db
      .select({ id: telemetrySessions.id })
      .from(telemetrySessions)
      .where(eq(telemetrySessions.id, fixture.sessions.gateway!));
    expect(sessions).toHaveLength(1);
  });

  test("another workspace's ids are not found, not readable by guessing", async () => {
    const elsewhere = await freshWorkspace();
    await expect(
      team.owner.caller.telemetry.getRequest({
        workspace: elsewhere,
        request: fixture.open.gateway!,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      team.owner.caller.telemetry.getSession({
        workspace: elsewhere,
        session: fixture.sessions.gateway!,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      team.owner.caller.telemetry.deleteRequest({
        workspace: elsewhere,
        request: fixture.open.gateway!,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("chat visibility for the owner", () => {
  test("lists show only requests of chats the owner sees, in full pages", async () => {
    const { owner } = team;
    const ids: string[] = [];
    let cursor: { startedAt: number; id: string } | null = null;
    do {
      const page = await owner.caller.telemetry.listRequests({
        workspace: team.workspace,
        limit: 2,
        cursor,
      });
      if (page.continueCursor) expect(page.page).toHaveLength(2);
      ids.push(...page.page.map((row) => row.id));
      cursor = page.continueCursor;
    } while (cursor);

    expect(new Set(ids)).toEqual(openIds());
    expect(ids).toHaveLength(openIds().size);
  });

  test("hidden requests are not found, however they are read", async () => {
    const { owner } = team;
    for (const request of Object.values(fixture.hidden)) {
      await expect(
        owner.caller.telemetry.getRequest({ workspace: team.workspace, request }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        owner.caller.telemetry.getRequestMessages({ workspace: team.workspace, request }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        owner.caller.telemetry.deleteRequest({ workspace: team.workspace, request }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    const rows = await db
      .select({ id: telemetryRequests.id })
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, team.workspace));
    for (const id of Object.values(fixture.hidden)) {
      expect(rows.map((row) => row.id)).toContain(id);
    }
  });

  test("hidden sessions are absent from lists and not found by id; filters cannot reach them", async () => {
    const { owner } = team;
    const sessions = await owner.caller.telemetry.listSessions({ workspace: team.workspace });
    expect(new Set(sessions.page.map((row) => row.id))).toEqual(
      new Set([fixture.sessions.gateway!, fixture.sessions.workspace!]),
    );
    for (const session of [fixture.sessions.hidden!, fixture.sessions.hiddenChild!]) {
      await expect(
        owner.caller.telemetry.getSession({ workspace: team.workspace, session }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        owner.caller.telemetry.listRequests({ workspace: team.workspace, session }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        owner.caller.telemetry.deleteSession({ workspace: team.workspace, session }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    const remaining = await db
      .select({ id: telemetryRequests.id })
      .from(telemetryRequests)
      .where(eq(telemetryRequests.sessionId, fixture.sessions.hidden!));
    expect(remaining).toHaveLength(2);
  });

  test("the summary and model filter count only visible requests", async () => {
    const summary = await team.owner.caller.telemetry.getSummary({
      workspace: team.workspace,
      since: 0,
    });
    expect(summary.requests).toBe(openIds().size);
    expect(summary.errors).toBe(0);
    expect(summary.topModels.map((row) => row.model).sort()).toEqual([
      "open/a",
      "open/b",
      "test/model",
    ]);
    expect(summary.topModels.some((row) => row.model.startsWith("hidden/"))).toBe(false);

    const hiddenModel = await team.owner.caller.telemetry.listRequests({
      workspace: team.workspace,
      model: "hidden/a",
    });
    expect(hiddenModel.page).toEqual([]);
    const hiddenStatus = await team.owner.caller.telemetry.listRequests({
      workspace: team.workspace,
      status: "error",
    });
    expect(hiddenStatus.page).toEqual([]);
  });

  test("a visible request does not reveal its hidden lineage parent", async () => {
    const detail = await team.owner.caller.telemetry.getRequest({
      workspace: team.workspace,
      request: fixture.open.afterHidden!,
    });
    expect(detail.related).toBeNull();
    expect(detail.request.lineage).toMatchObject({
      kind: "continue",
      request: fixture.hidden.memberPersonal,
    });
  });

  test("a shared chat the owner was picked for stays visible", async () => {
    const page = await team.owner.caller.telemetry.listRequests({
      workspace: team.workspace,
      model: "open/b",
    });
    expect(new Set(page.page.map((row) => row.id))).toEqual(
      new Set([fixture.open.ownerPersonal!, fixture.open.sharedWithOwner!]),
    );
  });
});

describe("settings", () => {
  test("defaults are off; disabling clears the content flags; retention keeps, sets and clears", async () => {
    const workspace = await freshWorkspace();
    const { telemetry } = team.owner.caller;
    expect(await telemetry.settings({ workspace })).toEqual({
      enabled: false,
      recordInputs: false,
      recordOutputs: false,
      recordChatroomContent: false,
    });

    expect(
      await telemetry.setSettings({
        workspace,
        enabled: true,
        recordInputs: true,
        recordOutputs: true,
        recordChatroomContent: true,
        retentionDays: 30,
      }),
    ).toEqual({
      enabled: true,
      recordInputs: true,
      recordOutputs: true,
      recordChatroomContent: true,
      retentionDays: 30,
    });

    // Omitting retention and the Chatroom switch keeps the stored values.
    await telemetry.setSettings({
      workspace,
      enabled: true,
      recordInputs: true,
      recordOutputs: false,
    });
    expect(await telemetry.settings({ workspace })).toEqual({
      enabled: true,
      recordInputs: true,
      recordOutputs: false,
      recordChatroomContent: true,
      retentionDays: 30,
    });

    // Disabling clears the content flags and the Chatroom switch, whatever was asked.
    await telemetry.setSettings({
      workspace,
      enabled: false,
      recordInputs: true,
      recordOutputs: true,
      recordChatroomContent: true,
    });
    expect(await telemetry.settings({ workspace })).toEqual({
      enabled: false,
      recordInputs: false,
      recordOutputs: false,
      recordChatroomContent: false,
      retentionDays: 30,
    });

    await telemetry.setSettings({
      workspace,
      enabled: false,
      recordInputs: false,
      recordOutputs: false,
      retentionDays: null,
    });
    expect(await telemetry.settings({ workspace })).toEqual({
      enabled: false,
      recordInputs: false,
      recordOutputs: false,
      recordChatroomContent: false,
    });
  });

  test("stored settings without the Chatroom switch parse as off", () => {
    expect(
      telemetrySettingsSchema.parse({ enabled: true, recordInputs: true, recordOutputs: true }),
    ).toEqual({
      enabled: true,
      recordInputs: true,
      recordOutputs: true,
      recordChatroomContent: false,
    });
  });

  test("retention must be a whole number of days from 1 to 3650", async () => {
    const workspace = await freshWorkspace();
    for (const retentionDays of [0, 3651, 1.5, -1]) {
      await expect(
        team.owner.caller.telemetry.setSettings({
          workspace,
          enabled: true,
          recordInputs: false,
          recordOutputs: false,
          retentionDays,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });
});

describe("keyset pagination", () => {
  test("pages are stable, complete and tie-safe while newer rows arrive", async () => {
    const workspace = await freshWorkspace();
    const tied = at(100);
    const ids = new Set<string>();
    for (const startedAt of [at(300), at(200), tied, tied, tied, at(50), at(10)]) {
      ids.add(await insertRequest(db, workspace, { startedAt }));
    }
    const expected = (
      await db
        .select({ id: telemetryRequests.id, startedAt: telemetryRequests.startedAt })
        .from(telemetryRequests)
        .where(eq(telemetryRequests.workspaceId, workspace))
    )
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || (a.id < b.id ? 1 : -1))
      .map((row) => row.id);

    const first = await team.owner.caller.telemetry.listRequests({ workspace, limit: 3 });
    expect(first.page.map((row) => row.id)).toEqual(expected.slice(0, 3));
    expect(first.continueCursor).not.toBeNull();

    // A newer request lands between the pages: the next page continues exactly where it left off.
    await insertRequest(db, workspace, { startedAt: at(1) });
    const second = await team.owner.caller.telemetry.listRequests({
      workspace,
      limit: 3,
      cursor: first.continueCursor,
    });
    expect(second.page.map((row) => row.id)).toEqual(expected.slice(3, 6));
    const third = await team.owner.caller.telemetry.listRequests({
      workspace,
      limit: 3,
      cursor: second.continueCursor,
    });
    expect(third.page.map((row) => row.id)).toEqual(expected.slice(6));
    expect(third.continueCursor).toBeNull();
  });

  test("status and model filters narrow the pages", async () => {
    const workspace = await freshWorkspace();
    await insertRequest(db, workspace, { startedAt: at(30), model: "m/a", status: "error" });
    await insertRequest(db, workspace, { startedAt: at(20), model: "m/a" });
    await insertRequest(db, workspace, { startedAt: at(10), model: "m/b", status: "error" });
    const { telemetry } = team.owner.caller;
    expect(
      (await telemetry.listRequests({ workspace, status: "error" })).page.map((row) => row.model),
    ).toEqual(["m/b", "m/a"]);
    expect(
      (await telemetry.listRequests({ workspace, model: "m/a", status: "error" })).page,
    ).toHaveLength(1);
  });
});

describe("summary", () => {
  test("counts, tokens and percentiles follow the requests since the cutoff", async () => {
    const workspace = await freshWorkspace();
    const base = { startedAt: at(100) };
    await insertRequest(db, workspace, {
      ...base,
      model: "A",
      durationMs: 100,
      ttftMs: 10,
      inputTokens: 10,
      outputTokens: 5,
    });
    await insertRequest(db, workspace, {
      ...base,
      model: "A",
      durationMs: 200,
      ttftMs: 20,
      inputTokens: 60,
      outputTokens: 40,
      totalTokens: 100,
    });
    await insertRequest(db, workspace, { ...base, model: "B", status: "error", durationMs: 300 });
    await insertRequest(db, workspace, {
      ...base,
      model: "A",
      status: "aborted",
      durationMs: 400,
      ttftMs: 30,
      inputTokens: 3,
      outputTokens: 4,
    });
    await insertRequest(db, workspace, {
      ...base,
      model: "B",
      durationMs: 1000,
      inputTokens: 1,
      outputTokens: 2,
    });
    // Before the cutoff: not counted.
    await insertRequest(db, workspace, { startedAt: at(100_000), model: "C", durationMs: 99_999 });

    const summary = await team.owner.caller.telemetry.getSummary({
      workspace,
      since: at(1000).getTime(),
    });
    expect(summary).toEqual({
      requests: 5,
      errors: 1,
      aborted: 1,
      errorRate: 0.2,
      inputTokens: 74,
      outputTokens: 51,
      totalTokens: 125,
      durationP50: 300,
      durationP95: 1000,
      ttftP50: 20,
      ttftP95: 30,
      topModels: [
        { model: "A", requests: 3, totalTokens: 122 },
        { model: "B", requests: 2, totalTokens: 3 },
      ],
    });
  });

  test("an empty range has no rate and no percentiles", async () => {
    const workspace = await freshWorkspace();
    const summary = await team.owner.caller.telemetry.getSummary({
      workspace,
      since: NOW + 60_000,
    });
    expect(summary).toEqual({
      requests: 0,
      errors: 0,
      aborted: 0,
      errorRate: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      topModels: [],
    });
  });
});

describe("getRequest", () => {
  test("returns blobs sealed as base64url, resolved changes and tools in request order", async () => {
    const workspace = await freshWorkspace();
    const system = await insertBlob(db, workspace, { kind: "system", sealed: true });
    const oldSystem = await insertBlob(db, workspace, { kind: "system", sealed: true });
    const params = await insertBlob(db, workspace, { kind: "params", sealed: true });
    const headers = await insertBlob(db, workspace, { kind: "headers" });
    const toolset = await insertToolset(db, workspace, 3);
    const oldToolset = await insertToolset(db, workspace, 1);
    const previousChain = await insertChain(db, workspace, 2, { sealed: true });
    const previousOutput = await insertChain(db, workspace, 1, {
      parentId: previousChain.nodeIds[1],
      parentDepth: 2,
      sealed: true,
    });
    const previous = await insertRequest(db, workspace, {
      startedAt: at(20),
      inputNodeId: previousChain.nodeIds[1],
      outputNodeId: previousOutput.nodeIds[0],
    });
    const chain = await insertChain(db, workspace, 2, {
      parentId: previousOutput.nodeIds[0],
      parentDepth: 3,
      sealed: true,
    });
    const output = await insertChain(db, workspace, 1, {
      parentId: chain.nodeIds[1],
      parentDepth: 5,
      sealed: true,
    });

    const id = await insertRequest(db, workspace, {
      startedAt: at(10),
      requestId: "capture-1",
      model: "gpt",
      provider: "openai",
      inputTokens: 7,
      estimatedCost: 0.5,
      lineageKind: "continue",
      lineageRequestId: previous,
      inputNodeId: chain.nodeIds[1],
      outputNodeId: output.nodeIds[0],
      systemBlobId: system,
      toolsetBlobId: toolset.toolsetId,
      paramsBlobId: params,
      headersBlobId: headers,
      attempts: [{ provider: "openai", startedAt: NOW, durationMs: 90, outcome: "ok" }],
      changes: {
        previous,
        model: { from: "old", to: "gpt" },
        system: { from: oldSystem, to: system },
        toolset: { from: oldToolset.toolsetId, to: toolset.toolsetId },
        params: { from: "collected-blob-id", to: params },
      },
    });

    const detail = await team.owner.caller.telemetry.getRequest({ workspace, request: id });
    expect(detail.request).toMatchObject({
      id,
      workspace,
      requestId: "capture-1",
      cost: 0.5,
      usage: { inputTokens: 7 },
      inputDepth: 5,
      attempts: [{ provider: "openai", outcome: "ok" }],
      changedFields: ["model", "system", "toolset", "params"],
    });
    expect(detail.request.sealedError).toBeUndefined();
    expect(detail.related).toMatchObject({ id: previous });
    // The previous request had two input messages and an output: the continuation shares three.
    expect(detail.prefixDepth).toBe(3);

    const [stored] = await db.select().from(telemetryBlobs).where(eq(telemetryBlobs.id, system));
    expect(detail.system).toMatchObject({ id: system, kind: "system", redacted: false });
    expect(fromBase64Url(detail.system!.sealed!.capsule)).toEqual(
      new Uint8Array(stored!.sealedCapsule!),
    );
    expect(fromBase64Url(detail.system!.sealed!.envelope)).toEqual(
      new Uint8Array(stored!.sealedEnvelope!),
    );
    expect(detail.system!.sealed).toMatchObject({
      epoch: 1,
      requestId: stored!.sealedRequestId,
    });
    expect(detail.headers).toMatchObject({ id: headers, redacted: true });
    expect(detail.headers!.sealed).toBeUndefined();
    expect(detail.tools.map((tool) => tool.id)).toEqual(toolset.toolIds);
    expect(detail.output).toMatchObject({ id: output.nodeIds[0], depth: 6 });
    expect(detail.output!.message.id).toBe(output.blobIds[0]!);

    expect(detail.changes!.model).toEqual({ from: "old", to: "gpt" });
    expect(detail.changes!.system).toMatchObject({
      from: { id: oldSystem },
      to: { id: system },
    });
    // A blob already collected reads as absent.
    expect(detail.changes!.params).toMatchObject({ from: null, to: { id: params } });
    expect(detail.changes!.tools!.from.map((tool) => tool.id)).toEqual(oldToolset.toolIds);
    expect(detail.changes!.tools!.to.map((tool) => tool.id)).toEqual(toolset.toolIds);
  });

  test("a failed request carries its sealed error; the reported cost wins over the estimate", async () => {
    const workspace = await freshWorkspace();
    const id = await insertRequest(db, workspace, {
      status: "error",
      requestId: "capture-err",
      estimatedCost: 1,
      reportedCost: 2,
      sealedErrorEpoch: 3,
      sealedErrorCapsule: Buffer.from([1, 2, 3]),
      sealedErrorEnvelope: Buffer.from([4, 5, 6]),
    });
    const { request } = await team.owner.caller.telemetry.getRequest({ workspace, request: id });
    expect(request.cost).toBe(2);
    expect(request.sealedError).toEqual({
      epoch: 3,
      requestId: "capture-err",
      capsule: "AQID",
      envelope: "BAUG",
    });
  });
});

describe("getRequestMessages", () => {
  test("pages the chain newest-first with an ancestor-proof cursor", async () => {
    const workspace = await freshWorkspace();
    const chain = await insertChain(db, workspace, 45, { sealed: true });
    const id = await insertRequest(db, workspace, {
      inputNodeId: chain.nodeIds[44],
      lineageKind: "retry",
      lineageDepth: 40,
    });
    const { telemetry } = team.owner.caller;

    const first = await telemetry.getRequestMessages({ workspace, request: id, limit: 20 });
    expect(first.nodes.map((node) => node.depth)).toEqual(
      Array.from({ length: 20 }, (_, index) => 26 + index),
    );
    expect(first.nodes.map((node) => node.id)).toEqual(chain.nodeIds.slice(25, 45));
    expect(first).toMatchObject({ total: 45, prefixDepth: 40, more: true });
    expect(first.nextCursor).toBe(chain.nodeIds[24]);
    expect(first.nodes.filter((node) => node.isNew).map((node) => node.depth)).toEqual([
      41, 42, 43, 44, 45,
    ]);
    expect(first.nodes[0]!.message.sealed).toBeDefined();

    const second = await telemetry.getRequestMessages({
      workspace,
      request: id,
      limit: 20,
      cursor: first.nextCursor,
    });
    expect(second.nodes.map((node) => node.id)).toEqual(chain.nodeIds.slice(5, 25));
    expect(second.nextCursor).toBe(chain.nodeIds[4]);

    const last = await telemetry.getRequestMessages({
      workspace,
      request: id,
      limit: 20,
      cursor: second.nextCursor,
    });
    expect(last.nodes.map((node) => node.id)).toEqual(chain.nodeIds.slice(0, 5));
    expect(last.more).toBe(false);
    expect(last.nextCursor).toBeUndefined();
  });

  test("a cursor off the request's own chain is rejected", async () => {
    const workspace = await freshWorkspace();
    const chain = await insertChain(db, workspace, 10);
    const fork = await insertChain(db, workspace, 3, {
      parentId: chain.nodeIds[4],
      parentDepth: 5,
    });
    const id = await insertRequest(db, workspace, { inputNodeId: chain.nodeIds[9] });
    const other = await freshWorkspace();
    const foreign = await insertChain(db, other, 3);
    const { telemetry } = team.owner.caller;

    // An ancestor of the request is fine, a sibling branch, a missing node or another workspace's are not.
    const ok = await telemetry.getRequestMessages({
      workspace,
      request: id,
      limit: 3,
      cursor: chain.nodeIds[4],
    });
    expect(ok.nodes.map((node) => node.id)).toEqual(chain.nodeIds.slice(2, 5));
    for (const cursor of [fork.nodeIds[1]!, foreign.nodeIds[1]!, "missing"]) {
      await expect(
        telemetry.getRequestMessages({ workspace, request: id, cursor }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  test("a request without messages has an empty chain", async () => {
    const workspace = await freshWorkspace();
    const id = await insertRequest(db, workspace);
    expect(
      await team.owner.caller.telemetry.getRequestMessages({ workspace, request: id }),
    ).toEqual({ nodes: [], prefixDepth: 0, total: 0, more: false });
  });
});

describe("sessions", () => {
  test("lists newest first with the last request time and a count capped at 100", async () => {
    const workspace = await freshWorkspace();
    const small = await insertSession(db, workspace, { startedAt: at(900) });
    for (const secondsAgo of [800, 700, 600]) {
      await insertRequest(db, workspace, { sessionId: small, startedAt: at(secondsAgo) });
    }
    const big = await insertSession(db, workspace, { startedAt: at(500) });
    await db.insert(telemetryRequests).values(
      Array.from({ length: 101 }, (_, index) => ({
        id: `${big}-${String(index).padStart(3, "0")}`,
        workspaceId: workspace,
        requestId: `${big}-${index}`,
        source: "gateway" as const,
        sessionId: big,
        model: "m",
        stream: false,
        status: "ok" as const,
        startedAt: at(400 - index),
        endedAt: at(400 - index),
        durationMs: 1,
        attempts: [],
        recordsInputs: false,
        recordsOutputs: false,
        lineageKind: "root" as const,
      })),
    );
    const empty = await insertSession(db, workspace, { startedAt: at(100) });

    const { telemetry } = team.owner.caller;
    const first = await telemetry.listSessions({ workspace, limit: 2 });
    expect(first.page.map((row) => row.id)).toEqual([empty, big]);
    expect(first.page[0]).toMatchObject({
      requestCount: 0,
      requestCountCapped: false,
      lastRequestAt: at(100).getTime(),
    });
    expect(first.page[1]).toMatchObject({
      requestCount: 100,
      requestCountCapped: true,
      lastRequestAt: at(400 - 100).getTime(),
    });

    const second = await telemetry.listSessions({
      workspace,
      limit: 2,
      cursor: first.continueCursor,
    });
    expect(second.page.map((row) => row.id)).toEqual([small]);
    expect(second.page[0]).toMatchObject({
      requestCount: 3,
      requestCountCapped: false,
      lastRequestAt: at(600).getTime(),
    });
    expect(second.continueCursor).toBeNull();
  });

  test("the timeline, branch lanes and subagent links of a session", async () => {
    const workspace = await freshWorkspace();
    const parent = await insertSession(db, workspace, { key: "parent", startedAt: at(900) });
    const child = await insertSession(db, workspace, {
      key: "child",
      parentKey: "parent",
      startedAt: at(800),
    });
    const base = await insertChain(db, workspace, 2);
    const reply = await insertChain(db, workspace, 1, {
      parentId: base.nodeIds[1],
      parentDepth: 2,
    });
    const next = await insertChain(db, workspace, 1, {
      parentId: reply.nodeIds[0],
      parentDepth: 3,
    });
    const a = await insertRequest(db, workspace, {
      sessionId: child,
      startedAt: at(300),
      inputNodeId: base.nodeIds[1],
      outputNodeId: reply.nodeIds[0],
    });
    const b = await insertRequest(db, workspace, {
      sessionId: child,
      startedAt: at(200),
      lineageKind: "continue",
      lineageRequestId: a,
      inputNodeId: next.nodeIds[0],
    });
    // A second continuation of `a` opens its own lane.
    const c = await insertRequest(db, workspace, {
      sessionId: child,
      startedAt: at(100),
      lineageKind: "continue",
      lineageRequestId: a,
      inputNodeId: next.nodeIds[0],
      changes: { previous: b, model: { from: "x", to: "y" } },
    });
    const { telemetry } = team.owner.caller;

    const full = await telemetry.getSession({ workspace, session: child });
    expect(full.requests.map((row) => row.id)).toEqual([a, b, c]);
    expect(full.requests.map((row) => row.prefixDepth)).toEqual([0, 3, 3]);
    expect(full.requests.map((row) => row.newMessages)).toEqual([2, 1, 1]);
    expect(full.requests[2]!.changedFields).toEqual(["model"]);
    expect(full.lanes).toEqual([
      { id: a, kind: "root", parentLane: null, forkRequest: null, forkDepth: 0, requests: [a, b] },
      { id: c, kind: "continue", parentLane: a, forkRequest: a, forkDepth: 3, requests: [c] },
    ]);
    expect(full.truncated).toBe(false);
    expect(full.parentSession).toEqual({ id: parent, key: "parent" });
    expect(full.children).toEqual([]);

    // A window that cuts the parent off still derives how much of the chain was shared.
    const cut = await telemetry.getSession({ workspace, session: child, limit: 2 });
    expect(cut.truncated).toBe(true);
    expect(cut.requests.map((row) => row.id)).toEqual([b, c]);
    expect(cut.requests.map((row) => row.prefixDepth)).toEqual([3, 3]);

    const top = await telemetry.getSession({ workspace, session: parent });
    expect(top.children).toEqual([{ id: child, key: "child" }]);
    expect(top.parentSession).toBeNull();
    expect(top.requests).toEqual([]);
  });
});

describe("deleting", () => {
  test("deleting a request removes it and queues one collection for the workspace", async () => {
    const workspace = await freshWorkspace();
    const keep = await insertRequest(db, workspace);
    const gone = await insertRequest(db, workspace);
    const { telemetry } = team.owner.caller;

    await telemetry.deleteRequest({ workspace, request: gone });
    await expect(telemetry.deleteRequest({ workspace, request: gone })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const rows = await db
      .select({ id: telemetryRequests.id })
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, workspace));
    expect(rows.map((row) => row.id)).toEqual([keep]);

    await telemetry.deleteRequest({ workspace, request: keep });
    const queued = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, TELEMETRY_GC_JOB), eq(jobs.state, "queued")));
    expect(
      queued.filter((job) => (job.payload as { workspaceId: string }).workspaceId === workspace),
    ).toHaveLength(1);
  });

  test("deleting a session removes its requests and the session, nothing of another chat", async () => {
    const workspace = await freshWorkspace();
    const session = await insertSession(db, workspace);
    const other = await insertSession(db, workspace);
    const inSession = [
      await insertRequest(db, workspace, { sessionId: session }),
      await insertRequest(db, workspace, { sessionId: session }),
    ];
    const elsewhere = await insertRequest(db, workspace, { sessionId: other });

    await team.owner.caller.telemetry.deleteSession({ workspace, session });
    const rows = await db
      .select({ id: telemetryRequests.id })
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, workspace));
    expect(rows.map((row) => row.id)).toEqual([elsewhere]);
    expect(inSession).toHaveLength(2);
    const sessions = await db
      .select({ id: telemetrySessions.id })
      .from(telemetrySessions)
      .where(eq(telemetrySessions.workspaceId, workspace));
    expect(sessions.map((row) => row.id)).toEqual([other]);
    await expect(
      team.owner.caller.telemetry.deleteSession({ workspace, session }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
