import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AcpTurnReport, AcpTurnUsage } from "contracts/acp/contract";
import type { StoredLocalUsageModel } from "contracts/usage/local";
import type { ModelsDevApi } from "contracts/gateway/models-dev";
import { and, eq, inArray, sql } from "drizzle-orm";

import { newId } from "platform/db/id";
import { acpCommands, acpSessions } from "agent-runtime/db/schema/acp";
import { chatCompletions, models } from "gateway/db/schema/gateway";
import { jobs } from "platform/db/schema/jobs";
import {
  acpModelPrices,
  acpUsage,
  type AgentTurnPricing,
  localUsage,
} from "agent-runtime/db/schema/usage";
import { workers } from "platform/db/schema/workers";
import type { Services } from "../http/services";
import type { Database } from "platform/ports/types";
import { createTestContext, getTestServices } from "../test/auth";
import { createKeyedChat, keyedTeam, type ChatTestUser, type KeyedTeam } from "../test/chats";
import { router } from "platform/trpc/init";
import { recordAcpTurn, type AcpTurnRecord } from "agent-runtime/usage/acp";
import { localUsageMachineProcedures } from "agent-runtime/usage/local";
import {
  PRICE_USAGE_JOB,
  priceUsage,
  priceUsagePayloadSchema,
  RESOLVE_PRICES_JOB,
  resolveModelPrices,
} from "agent-runtime/usage/pricing";
import { usageRouter } from "./router";

const testRouter = router({ usage: usageRouter, localUsage: router(localUsageMachineProcedures) });
type Caller = ReturnType<typeof testRouter.createCaller>;

const SONNET = "anthropic/claude-sonnet-4-5";
const DAY_MS = 24 * 60 * 60 * 1000;

let services: Services;
let db: Database;
let team: KeyedTeam;
let callers: Map<ChatTestUser, Caller>;
let worker: { id: string; caller: Caller };

beforeAll(async () => {
  services = await getTestServices();
  db = services.ports.db;
  team = await keyedTeam();
  callers = new Map();
  for (const user of [team.owner, team.member]) {
    callers.set(user, testRouter.createCaller(await createTestContext(user.headers)));
  }

  // Workspace rates for Sonnet: $3 / $15 per million tokens.
  await team.owner.caller.gateway.providers.import({
    workspace: team.workspace,
    provider: {
      slug: "anthropic",
      name: "Anthropic",
      npm: "@ai-sdk/anthropic",
      env: ["ANTHROPIC_API_KEY"],
    },
    models: [
      {
        global: {
          name: "Claude Sonnet 4.5",
          slug: SONNET,
          launch_date: Date.UTC(2025, 8, 29),
          type: "chat",
          description: "Test model",
          reasoning: true,
          features: {},
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["text"],
            tokenizer: "Claude",
          },
          author: { name: "Anthropic", slug: "anthropic" },
        },
        provider: {
          model: SONNET,
          context: 200_000,
          max_output: 64_000,
          pricing: { input: "0.000003", output: "0.000015" },
          supported_parameters: ["tools"],
          moderated: false,
        },
      },
    ],
  });

  // A Worker row and token directly: enrollment is covered by the workers suite.
  const workerId = newId();
  const keyId = newId();
  await db.insert(workers).values({
    id: workerId,
    workspaceId: team.workspace,
    name: "Laptop",
    status: "active",
    keyId,
    publicKey: "{}",
    thumbprint: newId(),
  });
  const { token } = await services.workerIssuer!.issue({
    workerId,
    keyId,
    workspaceId: team.workspace,
    identityEpoch: 1,
  });
  worker = {
    id: workerId,
    caller: testRouter.createCaller(
      await createTestContext(new Headers({ authorization: `Bearer ${token}` })),
    ),
  };
});

afterAll(async () => {
  // Queued usage jobs would otherwise be claimed by other suites' drains.
  await db.delete(jobs).where(inArray(jobs.type, [PRICE_USAGE_JOB, RESOLVE_PRICES_JOB]));
});

function callerOf(user: ChatTestUser): Caller {
  return callers.get(user)!;
}

/** A chat bound to an ACP session on the test Worker. */
async function acpChat(scope: "personal" | "workspace" = "workspace") {
  const { id: chatId } = await createKeyedChat(team, team.owner, scope);
  const sessionId = `session-${newId()}`;
  await db.insert(acpSessions).values({
    chatId,
    workspaceId: team.workspace,
    workerId: worker.id,
    agentId: "claude-agent",
    profile: "native",
    agentVersion: "1.0.0",
    cwd: "/tmp",
    sessionId,
    status: "idle",
  });
  return { chatId, sessionId };
}

async function command(chatId: string, kind: "prompt" | "cancel" = "prompt") {
  const id = newId();
  await db.insert(acpCommands).values({
    id,
    workspaceId: team.workspace,
    workerId: worker.id,
    chatId,
    kind,
    clientId: newId(),
    signerKeyId: "key",
    byUserId: team.owner.id,
    status: "claimed",
  });
  return id;
}

function turnInput(
  chatId: string,
  report: AcpTurnReport,
  tokens?: AcpTurnUsage,
  profile: "native" | "gateway" = "native",
): AcpTurnRecord {
  return {
    session: {
      chatId,
      workspaceId: team.workspace,
      workerId: worker.id,
      agentId: "claude-agent",
      profile,
    },
    report,
    tokens,
    stopReason: "end_turn",
  };
}

async function turnsOf(chatId: string) {
  return db.select().from(acpUsage).where(eq(acpUsage.chatId, chatId));
}

/** Payloads of queued `usage:price` jobs that contain `match`. */
async function priceJobs(match: object) {
  const rows = await db
    .select({ payload: jobs.payload })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, PRICE_USAGE_JOB),
        eq(jobs.state, "queued"),
        sql`${jobs.payload} @> ${JSON.stringify(match)}::text::jsonb`,
      ),
    );
  return rows.map((row) => priceUsagePayloadSchema.parse(row.payload));
}

async function localRow(sessionId: string) {
  const [row] = await db
    .select()
    .from(localUsage)
    .where(and(eq(localUsage.workerId, worker.id), eq(localUsage.sessionId, sessionId)));
  return row!;
}

describe("ACP turn usage", () => {
  test("a turn is recorded once per command and priced with workspace rates", async () => {
    const { chatId } = await acpChat();
    const commandId = await command(chatId);
    const input = turnInput(
      chatId,
      {
        command: commandId,
        startedAt: Date.now() - 5_000,
        model: { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
        // A subscription reports 0; the list-price estimate wins.
        cost: { amount: 0, currency: "USD" },
      },
      { inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000 },
    );

    expect(await db.transaction((tx) => recordAcpTurn(tx, input))).toBe(true);
    // The Worker retries a patch whose receipt it lost.
    expect(await db.transaction((tx) => recordAcpTurn(tx, input))).toBe(false);

    const [turn, ...others] = await turnsOf(chatId);
    expect(others).toHaveLength(0);
    expect(turn).toMatchObject({ commandId, userId: team.owner.id, pricingStatus: "pending" });
    const [job] = await priceJobs({ turns: [turn!.id] });
    expect(job).toBeDefined();

    await priceUsage(db, job!);
    const [priced] = await turnsOf(chatId);
    expect(priced!.pricingStatus).toBe("priced");
    expect(priced!.cost).toBeCloseTo(4.5);
    expect(priced!.priceKey).toBeNull();
    expect(priced!.pricing).toMatchObject({
      status: "priced",
      source: "workspace",
      provider: "anthropic",
      slug: SONNET,
      reportedCost: 0,
    } satisfies Partial<AgentTurnPricing>);
  });

  test("a model Radium does not price waits for one models.dev lookup", async () => {
    const { chatId } = await acpChat();
    const model = `gpt-5-codex-${newId()}`;
    const input = turnInput(
      chatId,
      { command: await command(chatId), startedAt: Date.now(), model: { id: model, name: model } },
      { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 },
    );
    await db.transaction((tx) => recordAcpTurn(tx, input));
    const [turn] = await turnsOf(chatId);
    await priceUsage(db, { turns: [turn!.id] });

    const [waiting] = await turnsOf(chatId);
    expect(waiting!.pricingStatus).toBe("pending");
    expect(waiting!.priceKey).not.toBeNull();
    const [queued] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.type, RESOLVE_PRICES_JOB), eq(jobs.state, "queued")));
    expect(queued).toBeDefined();

    const api = {
      openai: {
        id: "openai",
        name: "OpenAI",
        models: { [model]: { id: model, name: model, cost: { input: 1.25, output: 10 } } },
      },
    } satisfies ModelsDevApi;
    await resolveModelPrices(db, async () => api);

    const [priced] = await turnsOf(chatId);
    expect(priced!.priceKey).toBeNull();
    expect(priced!.pricing).toMatchObject({ status: "priced", source: "models.dev" });
    expect(priced!.cost).toBeCloseTo(1.25);
    const [price] = await db
      .select()
      .from(acpModelPrices)
      .where(eq(acpModelPrices.id, waiting!.priceKey!));
    expect(price).toMatchObject({ queued: false, match: { provider: "openai", modelId: model } });
    expect(price!.checkedAt).not.toBeNull();
  });

  test("a gateway-profile turn is not recorded", async () => {
    const { chatId } = await acpChat();
    const input = turnInput(
      chatId,
      { command: await command(chatId), startedAt: Date.now() },
      undefined,
      "gateway",
    );
    expect(await db.transaction((tx) => recordAcpTurn(tx, input))).toBe(false);
    expect(await turnsOf(chatId)).toHaveLength(0);
  });

  test("a non-prompt or another chat's command is ignored", async () => {
    const { chatId } = await acpChat();
    const other = await acpChat();
    for (const commandId of [await command(chatId, "cancel"), await command(other.chatId)]) {
      const input = turnInput(chatId, { command: commandId, startedAt: Date.now() });
      expect(await db.transaction((tx) => recordAcpTurn(tx, input))).toBe(false);
    }
    expect(await turnsOf(chatId)).toHaveLength(0);
  });
});

describe("local usage", () => {
  const day = "2026-12-01";
  const zen = `zen-${newId()}`;
  const priced = {
    model: "claude-sonnet-4-5",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cost: 0.01,
  };
  const unpriced = {
    model: zen,
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  const rows = [
    {
      agent: "claude",
      sessionId: "local-a",
      lastActivity: Date.now() - 60_000,
      totalTokens: 150,
      models: [priced],
    },
    {
      agent: "opencode",
      sessionId: "local-b",
      lastActivity: Date.now() - 60_000,
      totalTokens: 1_000_000,
      models: [unpriced],
    },
  ];

  test("reports upsert per session-day and price models ccusage could not", async () => {
    expect(await worker.caller.localUsage.cursor()).toBeNull();
    const firstSync = Date.now() - 10_000;
    await worker.caller.localUsage.report({ day, syncedAt: firstSync, rows });

    // Only the row with an unpriced model is queued for pricing.
    const [job, ...more] = await priceJobs({ local: [{ workerId: worker.id }] });
    expect(more).toHaveLength(0);
    expect(job!.local).toEqual([
      { workerId: worker.id, sessionId: "local-b", day, agent: "opencode" },
    ]);

    await priceUsage(db, job!);
    expect((await localRow("local-b")).priceKey).not.toBeNull();

    const api = {
      opencode: {
        id: "opencode",
        name: "OpenCode Zen",
        models: { [zen]: { id: zen, name: "Zen", cost: { input: 2, output: 0 } } },
      },
    } satisfies ModelsDevApi;
    await resolveModelPrices(db, async () => api);
    const released = await localRow("local-b");
    expect(released.priceKey).toBeNull();
    expect(released.models[0]!.estimatedCost).toBeCloseTo(2);

    // Unchanged rows only move `synced_at` forward and keep Radium's estimate.
    await db.delete(jobs).where(eq(jobs.type, PRICE_USAGE_JOB));
    await worker.caller.localUsage.report({ day, syncedAt: Date.now(), rows });
    const unchanged = await localRow("local-b");
    expect(unchanged.syncedAt.getTime()).toBeGreaterThan(firstSync);
    expect(unchanged.models[0]!.estimatedCost).toBeCloseTo(2);
    expect(await priceJobs({ local: [{ workerId: worker.id }] })).toHaveLength(0);
    await worker.caller.localUsage.report({ day, syncedAt: firstSync - DAY_MS, rows });
    expect((await localRow("local-b")).syncedAt).toEqual(unchanged.syncedAt);

    // A changed row replaces its models and is priced again.
    const grown = {
      ...rows[1]!,
      totalTokens: 2_000_000,
      models: [{ ...unpriced, inputTokens: 2_000_000 }],
    };
    await worker.caller.localUsage.report({ day, syncedAt: Date.now(), rows: [grown] });
    const changed = await localRow("local-b");
    expect(changed.totalTokens).toBe(2_000_000);
    expect(changed.models[0]!.estimatedCost).toBeUndefined();
    const [again] = await priceJobs({ local: [{ workerId: worker.id }] });
    await priceUsage(db, again!);
    expect((await localRow("local-b")).models[0]!.estimatedCost).toBeCloseTo(4);

    await expect(
      worker.caller.localUsage.report({ day: "yesterday", syncedAt: Date.now(), rows }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("finish advances the cursor and stores a short error for the owner only", async () => {
    await worker.caller.localUsage.finish({ syncedThrough: day, error: "x".repeat(400) });
    expect(await worker.caller.localUsage.cursor()).toBe(day);
    const [sync] = await callerOf(team.owner).usage.localSyncs({ workspace: team.workspace });
    expect(sync).toMatchObject({ workerId: worker.id, syncedThrough: day });
    expect(sync!.error).toHaveLength(300);

    // A failed sync keeps the cursor; a clean one clears the error.
    await worker.caller.localUsage.finish({});
    expect(await worker.caller.localUsage.cursor()).toBe(day);
    const [cleared] = await callerOf(team.owner).usage.localSyncs({ workspace: team.workspace });
    expect(cleared!.error).toBeUndefined();

    await expect(
      callerOf(team.member).usage.localSyncs({ workspace: team.workspace }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("chatCost", () => {
  async function completion(values: {
    chatId?: string;
    clientSession?: string;
    cost: number | null;
    createdAt?: Date;
  }) {
    const [model] = await db.select({ id: models.id }).from(models).where(eq(models.slug, SONNET));
    await db.insert(chatCompletions).values({
      id: newId(),
      workspaceId: team.workspace,
      chatId: values.chatId ?? null,
      clientSession: values.clientSession ?? null,
      provider: "anthropic",
      modelId: model!.id,
      streamed: false,
      canceled: false,
      genId: newId(),
      providerGenId: newId(),
      promptTokens: 10,
      completionTokens: 5,
      ttftMs: 1,
      genTimeMs: 2,
      finishReason: "stop",
      cost: values.cost,
      createdAt: values.createdAt ?? new Date(),
    });
  }

  async function turn(
    chatId: string,
    endedAt: string,
    status: AgentTurnPricing["status"],
    cost?: number,
  ) {
    await db.insert(acpUsage).values({
      id: newId(),
      workspaceId: team.workspace,
      chatId,
      workerId: worker.id,
      agentId: "claude-agent",
      commandId: newId(),
      startedAt: new Date(endedAt),
      endedAt: new Date(endedAt),
      pricing: { status, ...(cost === undefined ? {} : { cost }) },
      pricingStatus: status,
      cost: cost ?? null,
    });
  }

  async function local(
    sessionId: string,
    day: string,
    syncedAt: string,
    models: StoredLocalUsageModel[],
  ) {
    await db.insert(localUsage).values({
      workerId: worker.id,
      agent: "claude",
      sessionId,
      day,
      workspaceId: team.workspace,
      syncedAt: new Date(syncedAt),
      lastActivity: new Date(syncedAt),
      totalTokens: 1,
      models,
      priceKey: models.some((model) => model.cost === undefined) ? "lookup" : null,
    });
  }

  test("sums Gateway calls, local rows and uncovered turns without counting a day twice", async () => {
    const { chatId, sessionId } = await acpChat();
    const tokens = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 };

    await completion({ chatId, cost: 1 });
    // 2026-11-30 has Gateway calls: they replace that day's local rows and turns.
    await completion({
      clientSession: sessionId,
      cost: 2,
      createdAt: new Date("2026-11-30T12:00:00Z"),
    });
    await completion({
      clientSession: sessionId,
      cost: null,
      createdAt: new Date("2026-11-30T13:00:00Z"),
    });
    await local(sessionId, "2026-11-30", "2026-11-30T23:00:00Z", [
      { model: "a", ...tokens, cost: 10 },
    ]);
    await turn(chatId, "2026-11-30T10:00:00Z", "priced", 9);
    // 2026-11-29: ccusage read the logs at 20:00, covering turns that ended before.
    await local(sessionId, "2026-11-29", "2026-11-29T20:00:00Z", [
      { model: "a", ...tokens, cost: 0.25 },
      { model: "b", ...tokens },
    ]);
    await turn(chatId, "2026-11-29T10:00:00Z", "priced", 7);
    await turn(chatId, "2026-11-29T22:00:00Z", "unknown");
    // 2026-11-28: no local rows; turns count on their own.
    await turn(chatId, "2026-11-28T10:00:00Z", "priced", 0.5);
    await turn(chatId, "2026-11-28T11:00:00Z", "pending");

    const expected = { cost: 3.75, steps: 8, unknown: 2, pending: 2 };
    const ownerView = await callerOf(team.owner).usage.chatCost({ chatId });
    expect(ownerView).toMatchObject({ steps: 8, unknown: 2, pending: 2 });
    expect(ownerView!.cost).toBeCloseTo(expected.cost);
    // A workspace chat: every member reads the same total.
    expect(await callerOf(team.member).usage.chatCost({ chatId })).toEqual(ownerView);
  });

  test("a personal chat's cost is hidden from other members, the owner included", async () => {
    const { id: chatId } = await createKeyedChat(team, team.member, "personal");
    await completion({ chatId, cost: 1 });
    expect(await callerOf(team.member).usage.chatCost({ chatId })).toEqual({
      cost: 1,
      steps: 1,
      unknown: 0,
      pending: 0,
    });
    expect(await callerOf(team.owner).usage.chatCost({ chatId })).toBeNull();
  });
});
