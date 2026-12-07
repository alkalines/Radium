import { beforeAll, describe, expect, test } from "bun:test";
import type { StoredLocalUsageModel } from "contracts/usage/local";
import { eq } from "drizzle-orm";

import { newId } from "platform/db/id";
import { acpSessions } from "agent-runtime/db/schema/acp";
import { chats } from "platform/db/schema/chats";
import { apiKeys, chatCompletions, models, workspaceCredentials } from "gateway/db/schema/gateway";
import { acpUsage, localUsage } from "agent-runtime/db/schema/usage";
import { workers } from "platform/db/schema/workers";
import type { Database } from "platform/ports/types";
import { createTestContext, getTestServices } from "../test/auth";
import { createKeyedChat, keyedTeam, type KeyedTeam } from "../test/chats";
import { appRouter } from "../trpc/router";

const SLUG = `test-lab/activity-${newId()}`;
const SINCE = Date.UTC(2026, 10, 1);

let db: Database;
let modelId: string;

beforeAll(async () => {
  db = (await getTestServices()).ports.db;
});

/** A keyed team with the test model imported, one Worker, and row builders for its usage. */
async function fixture() {
  const team = await keyedTeam();
  await team.owner.caller.gateway.providers.import({
    workspace: team.workspace,
    provider: { slug: "acme", name: "Acme", npm: "@ai-sdk/openai", env: ["ACME_API_KEY"] },
    models: [
      {
        global: {
          name: "Activity Model",
          slug: SLUG,
          launch_date: Date.UTC(2025, 8, 29),
          type: "chat",
          description: "Test model",
          reasoning: true,
          features: {},
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["text"],
            tokenizer: "Other",
          },
          author: { name: "Test Lab", slug: "test-lab" },
        },
        provider: {
          model: SLUG,
          context: 200_000,
          max_output: 64_000,
          pricing: { input: "0.000003", output: "0.000015" },
          supported_parameters: ["tools"],
          moderated: false,
        },
      },
    ],
  });
  modelId = (await db.select({ id: models.id }).from(models).where(eq(models.slug, SLUG)))[0]!.id;

  const workerId = newId();
  await db.insert(workers).values({
    id: workerId,
    workspaceId: team.workspace,
    name: "Laptop",
    status: "active",
    keyId: newId(),
    publicKey: "{}",
    thumbprint: newId(),
  });

  const base = { workspaceId: team.workspace };
  return {
    team,
    workerId,
    completion: (
      values: {
        chatId?: string;
        clientSession?: string;
        apiKeyId?: string;
        credentialId?: string;
        cost: number | null;
        at?: Date | string;
      } & Partial<typeof chatCompletions.$inferInsert>,
    ) => {
      const { at, chatId, clientSession, apiKeyId, credentialId, ...rest } = values;
      return completionRow({
        ...base,
        chatId: chatId ?? null,
        clientSession: clientSession ?? null,
        apiKeyId: apiKeyId ?? null,
        credentialId: credentialId ?? null,
        createdAt: new Date(at ?? Date.UTC(2026, 10, 20)),
        ...rest,
      });
    },
    async turn(
      chatId: string,
      endedAt: string,
      cost: number,
      status: "priced" | "pending" = "priced",
    ) {
      await db.insert(acpUsage).values({
        id: newId(),
        ...base,
        chatId,
        workerId,
        agentId: "claude-agent",
        commandId: newId(),
        startedAt: new Date(endedAt),
        endedAt: new Date(endedAt),
        pricing: { status, cost },
        pricingStatus: status,
        cost,
      });
    },
    async local(sessionId: string, day: string, syncedAt: string, cost: number) {
      const model: StoredLocalUsageModel = {
        model: "a",
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        cost,
      };
      await db.insert(localUsage).values({
        workerId,
        agent: "claude",
        sessionId,
        day,
        ...base,
        syncedAt: new Date(syncedAt),
        lastActivity: new Date(syncedAt),
        totalTokens: 2,
        models: [model],
      });
    },
    /** A chat bound to an agent session on the Worker. */
    async acpChat(
      owner: KeyedTeam["owner"],
      scope: "personal" | "workspace" | "shared" = "workspace",
      members: KeyedTeam["owner"][] = [],
    ) {
      const { id: chatId } = await createKeyedChat(team, owner, scope, members);
      const sessionId = `session-${newId()}`;
      await db.insert(acpSessions).values({
        chatId,
        workspaceId: team.workspace,
        workerId,
        agentId: "claude-agent",
        profile: "native",
        agentVersion: "1.0.0",
        cwd: "/tmp",
        sessionId,
        status: "idle",
      });
      return { chatId, sessionId };
    },
  };
}

function completionRow(values: Partial<typeof chatCompletions.$inferInsert>) {
  return {
    id: newId(),
    workspaceId: "",
    provider: "acme",
    modelId,
    streamed: false,
    canceled: false,
    genId: newId(),
    providerGenId: newId(),
    promptTokens: 10,
    completionTokens: 5,
    ttftMs: 1,
    genTimeMs: 2,
    finishReason: "stop",
    ...values,
  } satisfies typeof chatCompletions.$inferInsert;
}

describe("access", () => {
  test("only the workspace owner reads activity and generations", async () => {
    const { team } = await fixture();
    const anonymous = appRouter.createCaller(await createTestContext());
    const input = { workspace: team.workspace, since: SINCE };

    await team.owner.caller.usage.activity(input);
    await team.owner.caller.usage.generations({ workspace: team.workspace });

    for (const user of [team.member, team.other]) {
      await expect(user.caller.usage.activity(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        user.caller.usage.generations({ workspace: team.workspace }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(team.stranger.caller.usage.activity(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      team.stranger.caller.usage.generations({ workspace: team.workspace }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(anonymous.usage.activity(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anonymous.usage.generations({ workspace: team.workspace })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});

describe("privacy", () => {
  test("chats the owner cannot read contribute no completions, turns, sessions or API traffic", async () => {
    const f = await fixture();
    const { team } = f;
    const own = await f.acpChat(team.owner);
    const memberShared = await f.acpChat(team.member, "workspace");
    const picked = await f.acpChat(team.member, "shared", [team.owner]);
    const personal = await f.acpChat(team.member, "personal");
    const unpicked = await f.acpChat(team.member, "shared", [team.other]);

    // Visible to the owner: 1 + 2 + 4. Hidden: personal 100, unpicked shared 200.
    const visible: Array<[string, number]> = [
      [own.chatId, 1],
      [memberShared.chatId, 2],
      [picked.chatId, 4],
    ];
    for (const [chatId, cost] of [
      ...visible,
      [personal.chatId, 100],
      [unpicked.chatId, 200],
    ] as const) {
      await db.insert(chatCompletions).values(f.completion({ chatId, cost }));
      await f.turn(chatId, "2026-11-20T10:00:00Z", cost);
    }
    // An agent's direct Gateway calls and local rows in a private chat's session stay hidden too,
    // instead of showing up as plain API traffic.
    await db
      .insert(chatCompletions)
      .values(f.completion({ clientSession: personal.sessionId, cost: 400 }));
    await f.local(personal.sessionId, "2026-11-20", "2026-11-20T23:00:00Z", 800);

    const activity = await team.owner.caller.usage.activity({
      workspace: team.workspace,
      since: SINCE,
    });
    expect(activity.summary).toMatchObject({ requests: 3, agentTurns: 3, localSessions: 0 });
    expect(activity.summary.spend).toBeCloseTo(14);
    expect(activity.harnesses.map((harness) => harness.id).sort()).toEqual([
      "acp:claude-agent",
      "radium",
    ]);

    const generations = await team.owner.caller.usage.generations({ workspace: team.workspace });
    // Logs list requests, not sessions: the direct API call stays; chat calls follow visibility.
    expect(generations.map((generation) => generation.cost).sort((a, b) => a! - b!)).toEqual([
      1, 2, 4, 400,
    ]);
  });
});

describe("coverage", () => {
  test("exact Gateway days replace local rows and turns, and local rows replace the turns they cover", async () => {
    const f = await fixture();
    const { team } = f;
    const { chatId, sessionId } = await f.acpChat(team.owner);

    // 11-28: Gateway calls tagged with the session replace that day's local row and turn.
    await db
      .insert(chatCompletions)
      .values(f.completion({ clientSession: sessionId, cost: 2, at: "2026-11-28T12:00:00Z" }));
    await f.local(sessionId, "2026-11-28", "2026-11-28T23:00:00Z", 10);
    await f.turn(chatId, "2026-11-28T10:00:00Z", 9);
    // 11-27: ccusage read the logs at 20:00, covering the turn that ended before it.
    await f.local(sessionId, "2026-11-27", "2026-11-27T20:00:00Z", 0.25);
    await f.turn(chatId, "2026-11-27T10:00:00Z", 7);
    await f.turn(chatId, "2026-11-27T22:00:00Z", 5);
    // 11-26: no local row, the turn counts on its own.
    await f.turn(chatId, "2026-11-26T10:00:00Z", 0.5);

    const input = { workspace: team.workspace, since: SINCE };
    const activity = await team.owner.caller.usage.activity(input);
    expect(activity.truncated).toBe(false);
    expect(activity.summary).toMatchObject({
      requests: 1,
      agentTurns: 2,
      localSessions: 1,
      gatewayCost: 2,
    });
    expect(activity.summary.agentCost).toBeCloseTo(5.75);
    expect(activity.summary.spend).toBeCloseTo(7.75);
    expect(activity.daily.map((day) => [day.date, day.requests, day.turns])).toEqual([
      ["2026-11-26", 0, 1],
      ["2026-11-27", 0, 1],
      ["2026-11-28", 1, 0],
    ]);
    // The session's calls, turns and local rows share one harness row.
    expect(activity.harnesses).toMatchObject([
      {
        id: "acp:claude-agent",
        kind: "agent",
        agentId: "claude-agent",
        requests: 1,
        turns: 2,
        sessions: 1,
      },
    ]);

    const gateway = await team.owner.caller.usage.activity({ ...input, sources: "gateway" });
    expect(gateway.summary).toMatchObject({ requests: 1, agentTurns: 0, localSessions: 0 });
    expect(gateway.summary.spend).toBeCloseTo(2);
  });

  test("the window starts at `since`", async () => {
    const f = await fixture();
    const { team } = f;
    await db.insert(chatCompletions).values(f.completion({ cost: 1, at: "2026-11-02T00:00:00Z" }));
    await db.insert(chatCompletions).values(f.completion({ cost: 1, at: "2026-10-30T23:59:59Z" }));
    const activity = await team.owner.caller.usage.activity({
      workspace: team.workspace,
      since: SINCE,
    });
    expect(activity.summary.requests).toBe(1);
  });
});

describe("project filter", () => {
  test("narrows every figure to a Project, `none` or the Gateway calls outside Chatroom", async () => {
    const f = await fixture();
    const { team } = f;
    const { id: project } = await team.owner.caller.projects.create({
      workspace: team.workspace,
      color: "lime",
    });
    const filed = await f.acpChat(team.owner);
    const unfiled = await f.acpChat(team.owner);
    await db.update(chats).set({ projectId: project }).where(eq(chats.id, filed.chatId));

    await db.insert(chatCompletions).values(f.completion({ chatId: filed.chatId, cost: 1 }));
    await db.insert(chatCompletions).values(f.completion({ chatId: unfiled.chatId, cost: 2 }));
    await db.insert(chatCompletions).values(f.completion({ cost: 4 }));
    await f.turn(filed.chatId, "2026-11-20T10:00:00Z", 8);
    await f.turn(unfiled.chatId, "2026-11-20T10:00:00Z", 16);

    const read = (projectFilter?: string) =>
      team.owner.caller.usage.activity({
        workspace: team.workspace,
        since: SINCE,
        ...(projectFilter ? { project: projectFilter } : {}),
      });

    const all = await read();
    expect(all.summary).toMatchObject({ requests: 3, agentTurns: 2 });
    expect(all.projects.map((row) => row.id).sort()).toEqual([project, "none", "outside"].sort());
    expect(all.projects.find((row) => row.id === project)).toMatchObject({
      color: "lime",
      requests: 1,
      turns: 1,
    });

    const filedOnly = await read(project);
    expect(filedOnly.summary).toMatchObject({ requests: 1, agentTurns: 1 });
    expect(filedOnly.summary.spend).toBeCloseTo(9);
    expect(filedOnly.projects.map((row) => row.id)).toEqual([project]);

    const none = await read("none");
    expect(none.summary).toMatchObject({ requests: 1, agentTurns: 1 });
    expect(none.summary.spend).toBeCloseTo(18);

    const outside = await read("outside");
    expect(outside.summary).toMatchObject({ requests: 1, agentTurns: 0 });
    expect(outside.summary.spend).toBeCloseTo(4);
  });
});

describe("truncation", () => {
  test("a window beyond 2,000 rows keeps the newest and flags it; generations cap at 200", async () => {
    const f = await fixture();
    const { team } = f;
    const rows = Array.from({ length: 2001 }, (_, index) =>
      f.completion({ cost: 1, at: new Date(Date.UTC(2026, 10, 10) + index * 1000) }),
    );
    for (let start = 0; start < rows.length; start += 500) {
      await db.insert(chatCompletions).values(rows.slice(start, start + 500));
    }

    const activity = await team.owner.caller.usage.activity({
      workspace: team.workspace,
      since: SINCE,
    });
    expect(activity.truncated).toBe(true);
    expect(activity.summary.requests).toBe(2000);

    const newest = await team.owner.caller.usage.generations({ workspace: team.workspace });
    expect(newest).toHaveLength(100);
    expect(newest[0]!.createdAt).toBe(Date.UTC(2026, 10, 10) + 2000 * 1000);
    const capped = await team.owner.caller.usage.generations({
      workspace: team.workspace,
      limit: 200,
    });
    expect(capped).toHaveLength(200);
    await expect(
      team.owner.caller.usage.generations({ workspace: team.workspace, limit: 201 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("generations", () => {
  test("returns key, credential, model and usage in one row, newest first, owner-visible only", async () => {
    const f = await fixture();
    const { team } = f;
    const keyId = newId();
    await db.insert(apiKeys).values({
      id: keyId,
      workspaceId: team.workspace,
      name: "CI key",
      hash: newId(),
      preview: "rad-sk-…aB12",
    });
    const credentialId = newId();
    await db.insert(workspaceCredentials).values({
      id: credentialId,
      workspaceId: team.workspace,
      provider: "acme",
      preview: { ACME_API_KEY: "sk-…1234" },
      label: "Primary",
      secretName: credentialId,
    });
    const own = await f.acpChat(team.owner);
    const personal = await f.acpChat(team.member, "personal");

    await db.insert(chatCompletions).values(
      f.completion({
        apiKeyId: keyId,
        credentialId,
        cost: 0.5,
        streamed: true,
        reasoningTokens: 3,
        cachedTokens: 4,
        at: "2026-11-21T10:00:00Z",
      }),
    );
    await db
      .insert(chatCompletions)
      .values(f.completion({ chatId: own.chatId, cost: null, at: "2026-11-22T10:00:00Z" }));
    await db
      .insert(chatCompletions)
      .values(f.completion({ chatId: personal.chatId, cost: 9, at: "2026-11-23T10:00:00Z" }));

    const generations = await team.owner.caller.usage.generations({ workspace: team.workspace });
    expect(generations).toHaveLength(2);
    expect(generations[0]).toMatchObject({
      createdAt: Date.UTC(2026, 10, 22, 10),
      apiKey: null,
      cost: null,
      model: { id: modelId, name: "Activity Model", slug: SLUG },
    });
    expect(generations[0]!.credentialName).toBeUndefined();
    expect(generations[1]).toMatchObject({
      apiKey: { name: "CI key", preview: "rad-sk-…aB12" },
      provider: "acme",
      credentialName: "Primary",
      streamed: true,
      canceled: false,
      promptTokens: 10,
      completionTokens: 5,
      reasoningTokens: 3,
      cachedTokens: 4,
      cost: 0.5,
      finishReason: "stop",
    });

    // Removing the credential keeps the row, without a credential name.
    await db.delete(workspaceCredentials).where(eq(workspaceCredentials.id, credentialId));
    const [, afterRemoval] = await team.owner.caller.usage.generations({
      workspace: team.workspace,
    });
    expect(afterRemoval!.credentialName).toBeUndefined();
  });
});
