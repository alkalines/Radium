import { DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";
import { DEFAULT_TELEMETRY_SETTINGS } from "contracts/telemetry/settings";
import { beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";

import { newId } from "platform/db/id";
import { workspaceMembers, workspaces, workspaceSettings } from "platform/db/schema/workspaces";
import { createTestContext, createTestUser } from "../test/auth";
import { migrateTestDatabase } from "../test/database";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure, workspaceProcedure } from "platform/workspaces/procedures";

// A throwaway router: the matrix exercises the middleware, not production procedures.
const testRouter = router({
  read: workspaceProcedure.query(({ ctx }) => ({
    id: ctx.workspace.id,
    role: ctx.workspace.role,
    settings: ctx.workspace.settings,
  })),
  echo: workspaceProcedure
    .input(z.object({ note: z.string() }))
    .query(({ ctx, input }) => ({ id: ctx.workspace.id, note: input.note })),
  owned: ownedWorkspaceProcedure.query(({ ctx }) => ({
    id: ctx.workspace.id,
    role: ctx.workspace.role,
  })),
});

type Caller = ReturnType<typeof testRouter.createCaller>;

let owner: Caller;
let member: Caller;
let stranger: Caller;
let anonymous: Caller;
let active: string;
let archived: string;
let configured: string;

beforeAll(async () => {
  await migrateTestDatabase();

  const [ownerUser, memberUser, strangerUser] = await Promise.all([
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ]);
  const ownerCtx = await createTestContext(ownerUser.headers);
  const { db } = ownerCtx;

  owner = testRouter.createCaller(ownerCtx);
  member = testRouter.createCaller(await createTestContext(memberUser.headers));
  stranger = testRouter.createCaller(await createTestContext(strangerUser.headers));
  anonymous = testRouter.createCaller(await createTestContext());

  active = newId();
  archived = newId();
  configured = newId();

  await db.insert(workspaces).values([
    { id: active, ownerId: ownerUser.id },
    { id: archived, ownerId: ownerUser.id, archivedAt: new Date() },
    { id: configured, ownerId: ownerUser.id },
  ]);
  await db.insert(workspaceMembers).values([
    { id: newId(), workspaceId: active, userId: memberUser.id },
    { id: newId(), workspaceId: archived, userId: memberUser.id },
  ]);
  await db.insert(workspaceSettings).values({
    workspaceId: configured,
    defaultModel: "openai/gpt-5",
    enableChainOfThought: false,
    workerTools: ["read", "bash"],
    routing: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first" },
  });
});

describe("workspaceProcedure", () => {
  test("owner and member get the workspace with their role", async () => {
    expect(await owner.read({ workspace: active })).toMatchObject({ id: active, role: "owner" });
    expect(await member.read({ workspace: active })).toMatchObject({ id: active, role: "member" });
  });

  test("other users, missing and archived workspaces are all NOT_FOUND", async () => {
    await expect(stranger.read({ workspace: active })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(owner.read({ workspace: newId() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(owner.read({ workspace: archived })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(member.read({ workspace: archived })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("no session is UNAUTHORIZED", async () => {
    await expect(anonymous.read({ workspace: active })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  test("procedures extend the input and keep the workspace field", async () => {
    expect(await member.echo({ workspace: active, note: "hi" })).toEqual({
      id: active,
      note: "hi",
    });
  });

  test("absent settings resolve to defaults", async () => {
    const { settings } = await member.read({ workspace: active });

    expect(settings).toEqual({
      defaultModel: null,
      titleModel: null,
      titleDecisionsModel: null,
      openUiRepairModel: null,
      enableChainOfThought: true,
      telemetry: DEFAULT_TELEMETRY_SETTINGS,
      builtinToolSets: [],
      disabledBuiltinToolSets: [],
      mcpServers: [],
      workerTools: [],
      routing: DEFAULT_ROUTING_SETTINGS,
      limits: { warnPercent: 80, criticalPercent: 95, lowBalance: 5 },
      systemPrompt: { enabled: true, modelIdentity: true },
      responseFormat: "openui",
      openUiHtmlView: false,
    });
  });

  test("stored settings are returned, unset fields still default", async () => {
    const { settings } = await owner.read({ workspace: configured });

    expect(settings).toMatchObject({
      defaultModel: "openai/gpt-5",
      titleModel: null,
      titleDecisionsModel: null,
      enableChainOfThought: false,
      workerTools: ["read", "bash"],
      routing: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first" },
      telemetry: DEFAULT_TELEMETRY_SETTINGS,
    });
  });
});

describe("ownedWorkspaceProcedure", () => {
  test("owner passes", async () => {
    expect(await owner.owned({ workspace: active })).toEqual({ id: active, role: "owner" });
  });

  test("member is FORBIDDEN", async () => {
    await expect(member.owned({ workspace: active })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("other users, missing and archived workspaces are NOT_FOUND", async () => {
    await expect(stranger.owned({ workspace: active })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(owner.owned({ workspace: newId() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(owner.owned({ workspace: archived })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(member.owned({ workspace: archived })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("no session is UNAUTHORIZED", async () => {
    await expect(anonymous.owned({ workspace: active })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});
