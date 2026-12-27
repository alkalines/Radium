import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { newId } from "platform/db/id";
import { chatMcpServers, chats, mcpServers, secrets } from "platform/db/schema";
import type { Database } from "platform/ports/types";
import {
  MCP_SECRET_NAME,
  workspaceExaSecretNamespace,
  workspaceMcpSecretNamespace,
} from "platform/secrets/namespaces";
import { getTestServices, createTestContext, createTestUser } from "../test/auth";
import { appRouter } from "../trpc/router";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import {
  closeInteraction,
  interactionResponse,
  openInteraction,
} from "chatroom/tools/interactions";
import { resolveChatTools } from "chatroom/tools/resolve";
import { discoverSkills, offeredSystemSkills, skillStates } from "chatroom/chats/skills";
import { systemSkills } from "chatroom";

type Caller = ReturnType<typeof appRouter.createCaller>;
type User = { id: string; email: string; caller: Caller };

let db: Database;
let anonymous: Caller;

async function signedIn(): Promise<User> {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  db = context.db;
  return { id: created.id, email: created.email, caller: appRouter.createCaller(context) };
}

async function team() {
  const [owner, member, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  return { owner, member, stranger, workspace };
}

async function insertChat(workspaceId: string, userId: string, scope: "personal" | "workspace") {
  const id = newId();
  await db.insert(chats).values({ id, workspaceId, userId, scope, e2eeId: newId(), keyEpoch: 1 });
  return id;
}

beforeAll(async () => {
  anonymous = appRouter.createCaller(await createTestContext());
});

test("only owners change skill availability; member turns see current system skills", async () => {
  const { owner, member, stranger, workspace } = await team();
  const input = { workspace, name: "radium-playground", scope: "system" as const, enabled: false };
  const turn = async () =>
    discoverSkills({
      // As in a default turn: the Dashboards set, and so its skill, is off.
      assets: offeredSystemSkills(systemSkills, []),
      states: await skillStates(db, workspace),
      workerId: null,
      enabled: true,
    });
  await expect(member.caller.skills.setEnabled(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(stranger.caller.skills.list({ workspace })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect((await turn()).skills).toMatchObject([{ scope: "system", name: input.name }]);
  await owner.caller.skills.setEnabled(input);
  expect((await member.caller.skills.list({ workspace })).disabled).toMatchObject([
    { name: input.name },
  ]);
  expect((await turn()).skills).toEqual([]);
  await owner.caller.skills.setEnabled({ ...input, enabled: true });
  expect((await turn()).skills).toMatchObject([{ scope: "system", name: input.name }]);
});

describe("MCP servers", () => {
  test("only the owner manages servers; members and strangers are refused", async () => {
    const { owner, member, stranger, workspace } = await team();
    const input = {
      workspace,
      name: "Docs",
      url: "https://mcp.example.test/mcp",
      auth: "none",
    } as const;

    await expect(member.caller.tools.createMcpServer(input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(stranger.caller.tools.createMcpServer(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.tools.createMcpServer(input)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    const { id } = await owner.caller.tools.createMcpServer(input);
    for (const [caller, code] of [
      [member.caller, "FORBIDDEN"],
      [stranger.caller, "NOT_FOUND"],
      [anonymous, "UNAUTHORIZED"],
    ] as const) {
      await expect(
        caller.tools.updateMcpServer({ workspace, server: id, name: "x" }),
      ).rejects.toMatchObject({ code });
      await expect(caller.tools.deleteMcpServer({ workspace, server: id })).rejects.toMatchObject({
        code,
      });
    }
  });

  test("members list names without URLs or previews; the owner sees both; tokens never return", async () => {
    const { owner, member, stranger, workspace } = await team();
    const { id } = await owner.caller.tools.createMcpServer({
      workspace,
      name: "Private",
      url: "https://mcp.example.test/mcp?key=abc",
      auth: "bearer",
      secret: "token-123456",
    });

    const [ownerView] = await owner.caller.tools.mcpServers({ workspace });
    expect(ownerView).toMatchObject({
      id,
      name: "Private",
      url: "https://mcp.example.test/mcp?key=abc",
      auth: "bearer",
      preview: { token: "****3456" },
      codeMode: true,
    });
    const [memberView] = await member.caller.tools.mcpServers({ workspace });
    expect(memberView).toMatchObject({ id, name: "Private", url: null, preview: null });
    expect(JSON.stringify([ownerView, memberView])).not.toContain("token-123456");
    await expect(stranger.caller.tools.mcpServers({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.tools.mcpServers({ workspace })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  test("bearer needs a token, urls must be http(s), updates keep or drop the token", async () => {
    const { owner, workspace } = await team();
    await expect(
      owner.caller.tools.createMcpServer({
        workspace,
        name: "A",
        url: "https://a.test",
        auth: "bearer",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      owner.caller.tools.createMcpServer({
        workspace,
        name: "A",
        url: "ftp://a.test",
        auth: "none",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const { id } = await owner.caller.tools.createMcpServer({
      workspace,
      name: "A",
      url: " https://a.test ",
      auth: "bearer",
      secret: "secret-0001",
    });
    const ref = { namespace: workspaceMcpSecretNamespace(workspace, id), name: MCP_SECRET_NAME };
    const { secrets: store } = await getTestServices();

    await owner.caller.tools.updateMcpServer({ workspace, server: id, name: "B", codeMode: false });
    expect(await owner.caller.tools.mcpServers({ workspace })).toMatchObject([
      { name: "B", url: "https://a.test/", codeMode: false, preview: { token: "****0001" } },
    ]);
    expect(await store.get(db, ref)).toMatchObject({ ok: true, value: "secret-0001" });

    await owner.caller.tools.updateMcpServer({ workspace, server: id, secret: "secret-0002" });
    expect(await store.get(db, ref)).toMatchObject({ ok: true, value: "secret-0002" });

    await owner.caller.tools.updateMcpServer({ workspace, server: id, auth: "none" });
    expect(await store.get(db, ref)).toMatchObject({ ok: false, reason: "not_found" });
    expect((await owner.caller.tools.mcpServers({ workspace }))[0]).toMatchObject({
      auth: "none",
      preview: null,
    });
    await expect(
      owner.caller.tools.updateMcpServer({ workspace, server: id, auth: "bearer" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("a server of another workspace is not found", async () => {
    const { owner, workspace } = await team();
    const { id: other } = await owner.caller.workspaces.create();
    const { id } = await owner.caller.tools.createMcpServer({
      workspace: other,
      name: "Other",
      url: "https://o.test",
      auth: "none",
    });
    await expect(
      owner.caller.tools.updateMcpServer({ workspace, server: id, name: "x" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await owner.caller.tools.deleteMcpServer({ workspace, server: id });
    expect(await db.select().from(mcpServers).where(eq(mcpServers.id, id))).toHaveLength(1);
  });

  test("deleting a server removes it from defaults and chat overrides and deletes its secret", async () => {
    const { owner, member, workspace } = await team();
    const { id } = await owner.caller.tools.createMcpServer({
      workspace,
      name: "Gone",
      url: "https://g.test",
      auth: "bearer",
      secret: "secret-9999",
    });
    const kept = (
      await owner.caller.tools.createMcpServer({
        workspace,
        name: "Kept",
        url: "https://k.test",
        auth: "none",
      })
    ).id;
    await owner.caller.tools.setDefaults({
      workspace,
      builtinToolSets: [],
      mcpServers: [id, kept],
    });
    const chatId = await insertChat(workspace, owner.id, "workspace");
    await owner.caller.tools.setChatTools({
      chatId,
      selection: { builtinToolSets: [], mcpServers: [id, kept] },
    });

    await owner.caller.tools.deleteMcpServer({ workspace, server: id });

    expect((await owner.caller.tools.defaults({ workspace })).mcpServers).toEqual([kept]);
    expect((await member.caller.workspaces.settings({ workspace })).mcpServers).toEqual([kept]);
    expect((await owner.caller.tools.chatTools({ chatId })).mcpServers).toEqual([kept]);
    expect(
      await db.select().from(chatMcpServers).where(eq(chatMcpServers.mcpServerId, id)),
    ).toEqual([]);
    const { secrets: store } = await getTestServices();
    expect(
      await store.get(db, {
        namespace: workspaceMcpSecretNamespace(workspace, id),
        name: MCP_SECRET_NAME,
      }),
    ).toMatchObject({ ok: false, reason: "not_found" });
    await owner.caller.tools.deleteMcpServer({ workspace, server: id });
  });
});

describe("Exa key", () => {
  test("owner-only, write-only: only a preview comes back", async () => {
    const { owner, member, stranger, workspace } = await team();

    expect(await owner.caller.tools.exaKey({ workspace })).toBeNull();
    await expect(
      member.caller.tools.setExaKey({ workspace, apiKey: "exa-key-1234" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      stranger.caller.tools.setExaKey({ workspace, apiKey: "exa-key-1234" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      anonymous.tools.setExaKey({ workspace, apiKey: "exa-key-1234" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await owner.caller.tools.setExaKey({ workspace, apiKey: " exa-key-1234 " });
    expect(await owner.caller.tools.exaKey({ workspace })).toEqual({ preview: "****1234" });
    await expect(member.caller.tools.exaKey({ workspace })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(stranger.caller.tools.exaKey({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.tools.exaKey({ workspace })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(owner.caller.tools.setExaKey({ workspace, apiKey: "  " })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    await expect(member.caller.tools.deleteExaKey({ workspace })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await owner.caller.tools.deleteExaKey({ workspace });
    expect(await owner.caller.tools.exaKey({ workspace })).toBeNull();
    const rows = await db.select().from(secrets);
    expect(rows.some((row) => row.namespace === workspaceExaSecretNamespace(workspace))).toBe(
      false,
    );
  });
});

describe("defaults", () => {
  test("members read, only the owner writes; selections are sanitized", async () => {
    const { owner, member, stranger, workspace } = await team();
    const { id: foreignWorkspace } = await owner.caller.workspaces.create();
    const foreign = (
      await owner.caller.tools.createMcpServer({
        workspace: foreignWorkspace,
        name: "F",
        url: "https://f.test",
        auth: "none",
      })
    ).id;
    const own = (
      await owner.caller.tools.createMcpServer({
        workspace,
        name: "O",
        url: "https://o.test",
        auth: "none",
      })
    ).id;

    expect((await member.caller.tools.defaults({ workspace })).builtinToolSets).toEqual([
      "question",
      "todo_write",
      "code_interpreter",
      "radium",
      "skills",
    ]);

    const selection = {
      builtinToolSets: ["web_search", "nope", "question"],
      mcpServers: [foreign, own, own, "missing"],
    };
    await expect(
      member.caller.tools.setDefaults({ workspace, ...selection }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      stranger.caller.tools.setDefaults({ workspace, ...selection }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(anonymous.tools.setDefaults({ workspace, ...selection })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(stranger.caller.tools.defaults({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.tools.defaults({ workspace })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    const saved = await owner.caller.tools.setDefaults({ workspace, ...selection });
    expect(saved).toEqual({ builtinToolSets: ["question", "web_search"], mcpServers: [own] });
    expect(await member.caller.tools.defaults({ workspace })).toEqual(saved);
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      builtinToolSets: ["web_search"],
      disabledBuiltinToolSets: ["todo_write", "code_interpreter", "radium", "skills"],
      mcpServers: [own],
    });
    expect(
      (await loadWorkspaceAccess(db, { workspace, userId: owner.id }))?.settings.mcpServers,
    ).toEqual([own]);
  });
});

describe("chat tools", () => {
  test("overrides inherit defaults until set; only managers set; servers are checked against the workspace", async () => {
    const { owner, member, stranger, workspace } = await team();
    const server = (
      await owner.caller.tools.createMcpServer({
        workspace,
        name: "S",
        url: "https://s.test",
        auth: "none",
      })
    ).id;
    const { id: foreignWorkspace } = await owner.caller.workspaces.create();
    const foreign = (
      await owner.caller.tools.createMcpServer({
        workspace: foreignWorkspace,
        name: "F",
        url: "https://f.test",
        auth: "none",
      })
    ).id;
    await owner.caller.tools.setDefaults({
      workspace,
      builtinToolSets: ["web_search"],
      mcpServers: [server],
    });

    const shared = await insertChat(workspace, owner.id, "workspace");
    const personal = await insertChat(workspace, owner.id, "personal");

    expect(await member.caller.tools.chatTools({ chatId: shared })).toEqual({
      builtinToolSets: ["web_search"],
      mcpServers: [server],
      source: "defaults",
    });

    const selection = { builtinToolSets: ["question"], mcpServers: [foreign, server] };
    await expect(
      member.caller.tools.setChatTools({ chatId: shared, selection }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      stranger.caller.tools.setChatTools({ chatId: shared, selection }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(anonymous.tools.setChatTools({ chatId: shared, selection })).rejects.toMatchObject(
      { code: "UNAUTHORIZED" },
    );
    await expect(member.caller.tools.chatTools({ chatId: personal })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.tools.chatTools({ chatId: shared })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    await owner.caller.tools.setChatTools({ chatId: shared, selection });
    expect(await member.caller.tools.chatTools({ chatId: shared })).toEqual({
      builtinToolSets: ["question"],
      mcpServers: [server],
      source: "chat",
    });

    await owner.caller.tools.setChatTools({ chatId: shared, selection: null });
    expect((await member.caller.tools.chatTools({ chatId: shared })).source).toBe("defaults");
  });

  test("the workspace owner manages workspace chats of members", async () => {
    const { owner, member, workspace } = await team();
    const chatId = await insertChat(workspace, member.id, "workspace");
    await owner.caller.tools.setChatTools({
      chatId,
      selection: { builtinToolSets: [], mcpServers: [] },
    });
    expect(await member.caller.tools.chatTools({ chatId })).toMatchObject({
      source: "chat",
      builtinToolSets: [],
    });
  });
});

describe("resolveChatTools", () => {
  test("applies inheritance and decrypts credentials only for enabled tools", async () => {
    const { owner, workspace } = await team();
    const { secrets: store } = await getTestServices();
    const bearer = (
      await owner.caller.tools.createMcpServer({
        workspace,
        name: "B",
        url: "https://b.test",
        auth: "bearer",
        secret: "bearer-token",
      })
    ).id;
    const open = (
      await owner.caller.tools.createMcpServer({
        workspace,
        name: "O",
        url: "https://o.test",
        auth: "none",
        codeMode: false,
      })
    ).id;
    await owner.caller.tools.setExaKey({ workspace, apiKey: "exa-secret" });
    const chatId = await insertChat(workspace, owner.id, "workspace");
    const row = async () => (await db.select().from(chats).where(eq(chats.id, chatId)))[0]!;

    expect(await resolveChatTools(db, store, await row(), { id: workspace })).toEqual({
      builtinToolSets: ["question", "todo_write", "code_interpreter", "radium", "skills"],
      mcpServers: [],
      exaApiKey: null,
    });

    await owner.caller.tools.setDefaults({
      workspace,
      builtinToolSets: ["web_search"],
      mcpServers: [bearer, open],
    });
    expect(await resolveChatTools(db, store, await row(), { id: workspace })).toEqual({
      builtinToolSets: ["web_search"],
      mcpServers: [
        {
          id: bearer,
          name: "B",
          url: "https://b.test/",
          codeMode: true,
          headers: { Authorization: "Bearer bearer-token" },
        },
        { id: open, name: "O", url: "https://o.test/", codeMode: false },
      ],
      exaApiKey: "exa-secret",
    });

    await owner.caller.tools.setChatTools({
      chatId,
      selection: { builtinToolSets: ["question"], mcpServers: [open] },
    });
    const overridden = await resolveChatTools(db, store, await row(), { id: workspace });
    expect(overridden.builtinToolSets).toEqual(["question"]);
    expect(overridden.mcpServers.map((server) => server.id)).toEqual([open]);
    expect(overridden.exaApiKey).toBeNull();
  });
});

describe("Code Mode interactions", () => {
  test("only the opening user answers, once, with the right kind; keys expire", async () => {
    const { owner, member, workspace } = await team();
    const { kv } = await createTestContext();
    const chatId = await insertChat(workspace, owner.id, "workspace");
    const id = await openInteraction(kv, { chatId, userId: owner.id, kind: "approval" });

    const ttl = Number(await kv.command("PTTL", [`codemode:interaction:${id}`]));
    expect(ttl).toBeGreaterThan(0);
    expect(await interactionResponse(kv, id)).toBeNull();

    const approve = { kind: "approval", approved: true } as const;
    await expect(
      member.caller.tools.answerInteraction({ interaction: id, response: approve }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      anonymous.tools.answerInteraction({ interaction: id, response: approve }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      owner.caller.tools.answerInteraction({ interaction: "missing", response: approve }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      owner.caller.tools.answerInteraction({
        interaction: id,
        response: { kind: "question", dismissed: true },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await owner.caller.tools.answerInteraction({ interaction: id, response: approve });
    expect(await interactionResponse(kv, id)).toEqual(approve);
    await expect(
      owner.caller.tools.answerInteraction({
        interaction: id,
        response: { kind: "approval", approved: false },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await interactionResponse(kv, id)).toEqual(approve);

    await closeInteraction(kv, id);
    expect(await interactionResponse(kv, id)).toBeNull();
    await expect(
      owner.caller.tools.answerInteraction({ interaction: id, response: approve }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("a user who lost the chat cannot answer", async () => {
    const { owner, workspace } = await team();
    const { kv } = await createTestContext();
    const chatId = await insertChat(workspace, owner.id, "personal");
    const outsider = await signedIn();
    const id = await openInteraction(kv, { chatId, userId: outsider.id, kind: "question" });
    await expect(
      outsider.caller.tools.answerInteraction({
        interaction: id,
        response: { kind: "question", answers: [["a"]] },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
