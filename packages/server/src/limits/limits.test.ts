import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { limitNotificationBody, notificationAad } from "contracts/notifications/contract";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { fromBase64Url, openBox } from "radium-crypto";

import { newId } from "platform/db/id";
import {
  chatCompletions,
  credentialLimits,
  limitEvents,
  models,
  workspaceCredentials,
} from "gateway/db/schema/gateway";
import { jobs } from "platform/db/schema/jobs";
import { secrets } from "platform/db/schema/secrets";
import { ANNOUNCE_NOTIFICATIONS_JOB } from "observability/notifications/jobs";
import { notifyBestEffort } from "observability/notifications/notify";
import type { Database } from "platform/ports/types";
import { workspaceProviderSecretNamespace } from "platform/secrets/namespaces";
import { gatewayConfig } from "gateway";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { createIdentity } from "../test/e2ee";
import { appRouter } from "../trpc/router";
import { pruneLimitEvents } from "gateway/limits/events";
import {
  claimDuePolls,
  claimRefresh,
  pollBackoffMs,
  refreshDueBudgets,
  runLimitsPoll,
} from "gateway/limits/poll";
import { recordAttemptLimits } from "gateway/limits/store";

type Caller = ReturnType<typeof appRouter.createCaller>;
type User = { id: string; email: string; caller: Caller };
type Services = Awaited<ReturnType<typeof getTestServices>>;

let services: Services;
let db: Database;
let anonymous: Caller;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function signedIn(): Promise<User> {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  return { id: created.id, email: created.email, caller: appRouter.createCaller(context) };
}

function importModel(slug: string): ImportModel {
  return {
    global: {
      name: slug,
      slug,
      launch_date: Date.UTC(2026, 0, 1),
      type: "chat",
      description: "Test model",
      reasoning: false,
      features: {},
      architecture: { input_modalities: ["text"], output_modalities: ["text"], tokenizer: "GPT" },
      author: { name: "Test Author", slug: "test-author" },
    },
    provider: {
      model: slug,
      context: 128_000,
      max_output: 4096,
      pricing: { input: "0.000001", output: "0.000002" },
      supported_parameters: ["tools"],
      moderated: false,
    },
  };
}

/** A workspace with an OpenRouter provider (pollable, accepts a limit key) and one credential. */
async function setup() {
  const [owner, member, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  const modelSlug = `m-${crypto.randomUUID()}`;
  await owner.caller.gateway.providers.import({
    workspace,
    provider: {
      slug: "openrouter",
      name: "OpenRouter",
      npm: "@openrouter/ai-sdk-provider",
      env: ["OPENROUTER_API_KEY"],
    },
    models: [importModel(modelSlug)],
  });
  const { id: credential } = await owner.caller.gateway.credentials.create({
    workspace,
    provider: "openrouter",
    label: "Work",
    values: { OPENROUTER_API_KEY: "sk-or-0001" },
  });
  const [model] = await db.select({ id: models.id }).from(models).where(eq(models.slug, modelSlug));
  return { owner, member, stranger, workspace, credential, modelId: model!.id };
}

async function limitRow(credential: string) {
  const [row] = await db
    .select()
    .from(credentialLimits)
    .where(eq(credentialLimits.credentialId, credential));
  return row!;
}

async function eventsOf(workspace: string) {
  return await db
    .select()
    .from(limitEvents)
    .where(eq(limitEvents.workspaceId, workspace))
    .orderBy(limitEvents.occurredAt, limitEvents.id);
}

async function insertCompletion(args: {
  workspaceId: string;
  credentialId: string;
  modelId: string;
  cost: number | null;
  createdAt?: Date;
}) {
  await db.insert(chatCompletions).values({
    id: newId(),
    workspaceId: args.workspaceId,
    provider: "openrouter",
    credentialId: args.credentialId,
    modelId: args.modelId,
    streamed: false,
    canceled: false,
    genId: newId(),
    providerGenId: newId(),
    promptTokens: 10,
    completionTokens: 5,
    ttftMs: 1,
    genTimeMs: 2,
    finishReason: "stop",
    cost: args.cost,
    createdAt: args.createdAt ?? new Date(),
  });
}

function pollDeps() {
  return {
    db,
    kv: services.ports.kv,
    secrets: services.secrets,
    config: gatewayConfig(services.env),
    notify: (tx: typeof db, input: Parameters<typeof notifyBestEffort>[1]) =>
      notifyBestEffort(tx, input),
  };
}

/** Notify port for direct recordAttemptLimits calls, as the host wires it. */
const notifyPort = (tx: typeof db, input: Parameters<typeof notifyBestEffort>[1]) =>
  notifyBestEffort(tx, input);

function weekly(used: number, overrides: Record<string, unknown> = {}) {
  return {
    id: "codex:secondary",
    label: "Weekly",
    scope: "credential" as const,
    unit: "percent" as const,
    used,
    windowSeconds: 7 * 24 * 3600,
    resetsAt: Date.now() + 3 * 24 * 3600_000,
    source: "header" as const,
    observedAt: Date.now(),
    ...overrides,
  };
}

/** Answers OpenRouter's usage endpoints; everything else goes to the real fetch. */
function stubOpenRouter(status = 200) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://openrouter.ai/")) return realFetch(input, init);
    calls.push(url);
    if (status !== 200) return new Response("denied", { status });
    return Response.json({
      data: {
        limit: 30,
        limit_remaining: 20,
        limit_reset: "monthly",
        usage: 10,
        is_free_tier: false,
      },
    });
  }) as unknown as typeof fetch;
  return calls;
}

beforeAll(async () => {
  services = await getTestServices();
  db = services.ports.db;
  anonymous = appRouter.createCaller(await createTestContext());
});

describe("gateway.limits authorization", () => {
  test("owner-only: member FORBIDDEN, stranger NOT_FOUND, anonymous UNAUTHORIZED", async () => {
    const { owner, member, stranger, workspace, credential } = await setup();
    const calls = (caller: Caller) => ({
      list: () => caller.gateway.limits.list({ workspace }),
      settings: () => caller.gateway.limits.settings({ workspace }),
      setSettings: () =>
        caller.gateway.limits.setSettings({
          workspace,
          settings: { warnPercent: 70, criticalPercent: 90, lowBalance: 1 },
        }),
      setBudget: () =>
        caller.gateway.limits.setBudget({
          workspace,
          credential,
          budget: { amount: 5, period: "day" },
        }),
      setLimitKey: () =>
        caller.gateway.limits.setLimitKey({ workspace, credential, key: "sk-or-management" }),
      listEvents: () => caller.gateway.limits.listEvents({ workspace }),
      refresh: () => caller.gateway.limits.refresh({ workspace, credential }),
    });

    for (const call of Object.values(calls(member.caller))) {
      await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    for (const call of Object.values(calls(stranger.caller))) {
      await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    for (const call of Object.values(calls(anonymous))) {
      await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }

    stubOpenRouter();
    for (const call of Object.values(calls(owner.caller))) await call();
  });

  test("an owner cannot touch another workspace's credential", async () => {
    const mine = await setup();
    const theirs = await setup();
    await expect(
      mine.owner.caller.gateway.limits.setBudget({
        workspace: mine.workspace,
        credential: theirs.credential,
        budget: { amount: 5, period: "day" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      mine.owner.caller.gateway.limits.refresh({
        workspace: mine.workspace,
        credential: theirs.credential,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await limitRow(theirs.credential)).meters).toEqual([]);
  });
});

describe("settings and listing", () => {
  test("settings default, validate and persist", async () => {
    const { owner, workspace } = await setup();
    expect(await owner.caller.gateway.limits.settings({ workspace })).toEqual({
      warnPercent: 80,
      criticalPercent: 95,
      lowBalance: 5,
    });
    await expect(
      owner.caller.gateway.limits.setSettings({
        workspace,
        settings: { warnPercent: 90, criticalPercent: 80, lowBalance: 1 },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await owner.caller.gateway.limits.setSettings({
      workspace,
      settings: { warnPercent: 70, criticalPercent: 90, lowBalance: 1 },
    });
    expect(await owner.caller.gateway.limits.settings({ workspace })).toEqual({
      warnPercent: 70,
      criticalPercent: 90,
      lowBalance: 1,
    });
  });

  test("a credential has a limit row from creation; the list joins provider, adapter and budget", async () => {
    const { owner, workspace, credential } = await setup();

    const row = await limitRow(credential);
    expect(row.nextPollAt).not.toBeNull();

    await owner.caller.gateway.limits.setBudget({
      workspace,
      credential,
      budget: { amount: 5, period: "month" },
    });
    const [entry, ...rest] = await owner.caller.gateway.limits.list({ workspace });
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      credential,
      provider: "openrouter",
      providerName: "OpenRouter",
      credentialName: "Work",
      enabled: true,
      pollable: true,
      budget: { amount: 5, period: "month" },
      limitKey: { label: "Management key" },
      meters: [{ id: "budget", unit: "usd", used: 0, limit: 5, source: "metered" }],
    });
    expect(entry!.nextPollAt).toBeGreaterThan(0);
    expect(entry!.limitKey?.preview).toBeUndefined();
  });

  test("the limit key lives in Secret Store, shows a preview, and removing it drops the balance meter", async () => {
    const { owner, workspace, credential } = await setup();
    await owner.caller.gateway.limits.setLimitKey({
      workspace,
      credential,
      key: "sk-or-management-1234",
    });

    const [entry] = await owner.caller.gateway.limits.list({ workspace });
    expect(entry!.limitKey?.preview).toBe("****1234");
    const namespace = workspaceProviderSecretNamespace(workspace, "openrouter");
    const stored = await services.secrets.get(db, { namespace, name: `${credential}:limit-key` });
    expect(stored).toMatchObject({ ok: true, value: "sk-or-management-1234" });

    await db
      .update(credentialLimits)
      .set({
        meters: [
          {
            id: "openrouter:credits",
            label: "Account balance",
            scope: "account",
            unit: "usd",
            remaining: 3,
            source: "poll",
            observedAt: Date.now(),
          },
        ],
      })
      .where(eq(credentialLimits.credentialId, credential));
    await owner.caller.gateway.limits.setLimitKey({ workspace, credential, key: null });
    expect((await limitRow(credential)).meters).toEqual([]);
    expect(
      await db
        .select({ id: secrets.id })
        .from(secrets)
        .where(and(eq(secrets.namespace, namespace), eq(secrets.name, `${credential}:limit-key`))),
    ).toEqual([]);
    expect(
      (await owner.caller.gateway.limits.list({ workspace }))[0]!.limitKey?.preview,
    ).toBeUndefined();
  });

  test("removing a credential deletes its limit row; events keep its name", async () => {
    const { owner, workspace, credential } = await setup();
    await recordAttemptLimits(db, {
      workspaceId: workspace,
      provider: "openrouter",
      credentialId: credential,
      outcome: { type: "failure", status: 401, message: "bad key" },
    });
    await owner.caller.gateway.credentials.remove({ workspace, credential });

    expect(
      await db.select().from(credentialLimits).where(eq(credentialLimits.credentialId, credential)),
    ).toEqual([]);
    const [event] = await eventsOf(workspace);
    expect(event).toMatchObject({
      kind: "credential_expired",
      credentialId: null,
      credentialName: "Work",
    });
  });
});

describe("attempt limits and events", () => {
  test("headers raise threshold events once, with the full payload and message", async () => {
    const { owner, workspace, credential } = await setup();
    const record = (used: number) =>
      recordAttemptLimits(db, {
        workspaceId: workspace,
        provider: "openrouter",
        credentialId: credential,
        observation: { meters: [weekly(used)], plan: "plus" },
        outcome: { type: "success" },
      });

    await record(50);
    await record(85);
    await record(86);
    await record(97);

    const events = await eventsOf(workspace);
    expect(events.map((event) => event.kind)).toEqual(["limit_low", "limit_critical"]);
    expect(events[0]).toMatchObject({
      credentialId: credential,
      credentialName: "Work",
      providerName: "OpenRouter",
      threshold: 80,
      snapshot: { plan: "plus" },
      settings: { warnPercent: 80, criticalPercent: 95, lowBalance: 5 },
    });
    expect(events[0]!.message).toMatch(/^Work: Weekly limit at 85% \(resets in 3d\)$/);
    expect(events[0]!.previous).toMatchObject({ used: 50 });

    const row = await limitRow(credential);
    expect(row.plan).toBe("plus");
    expect(row.passiveAt).not.toBeNull();
    expect(row.meters).toMatchObject([{ id: "codex:secondary", used: 97 }]);

    const listed = await owner.caller.gateway.limits.listEvents({ workspace });
    expect(listed.events.map((event) => event.kind)).toEqual(["limit_critical", "limit_low"]);
    expect(listed.nextCursor).toBeNull();
  });

  test("sub-point passive updates are throttled", async () => {
    const { workspace, credential } = await setup();
    const record = (used: number) =>
      recordAttemptLimits(db, {
        workspaceId: workspace,
        provider: "openrouter",
        credentialId: credential,
        observation: { meters: [weekly(used)] },
        outcome: { type: "success" },
      });
    await record(40);
    await record(40.4);
    expect((await limitRow(credential)).meters[0]!.used).toBe(40);
    await record(42);
    expect((await limitRow(credential)).meters[0]!.used).toBe(42);
  });

  test("401 marks the credential expired once; a success restores it", async () => {
    const { workspace, credential } = await setup();
    const fail = () =>
      recordAttemptLimits(db, {
        workspaceId: workspace,
        provider: "openrouter",
        credentialId: credential,
        outcome: { type: "failure", status: 401, message: "invalid key" },
      });
    await fail();
    await fail();
    expect((await limitRow(credential)).expiredAt).not.toBeNull();

    await recordAttemptLimits(db, {
      workspaceId: workspace,
      provider: "openrouter",
      credentialId: credential,
      outcome: { type: "success" },
    });
    expect((await limitRow(credential)).expiredAt).toBeNull();

    const events = await eventsOf(workspace);
    expect(events.map((event) => [event.kind, event.status])).toEqual([
      ["credential_expired", 401],
      ["credential_restored", null],
    ]);
    expect(events[0]!.message).toBe(
      "Work: OpenRouter rejected the credential (401); reconnect or replace it: invalid key",
    );
  });

  test("events notify the workspace owner only, sealed; archived workspaces stay quiet", async () => {
    const { owner, member, stranger, workspace, credential } = await setup();
    const identity = await createIdentity(db, owner.id);
    await recordAttemptLimits(
      db,
      {
        workspaceId: workspace,
        provider: "openrouter",
        credentialId: credential,
        observation: { meters: [weekly(50)] },
        outcome: { type: "success" },
      },
      notifyPort,
    );
    await recordAttemptLimits(
      db,
      {
        workspaceId: workspace,
        provider: "openrouter",
        credentialId: credential,
        observation: { meters: [weekly(85)] },
        outcome: { type: "success" },
      },
      notifyPort,
    );

    const [told] = await owner.caller.notifications.recent();
    expect(told).toMatchObject({
      kind: "limit_low",
      category: "limits",
      workspace,
      path: "/gateway/limits",
      title: "Usage limit low",
    });
    const opened = await openBox({
      seed: identity.encryption.seed,
      box: fromBase64Url(told!.sealed!.box),
      aad: notificationAad(owner.id, workspace, told!.id),
      pad: "short",
    });
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual({
      title: "Usage limit low",
      body: limitNotificationBody({
        credential: "Work",
        provider: "OpenRouter",
        meter: weekly(85).label,
      }),
    });
    expect(await member.caller.notifications.recent()).toEqual([]);
    expect(await stranger.caller.notifications.recent()).toEqual([]);

    // Open Tabs are told through a job: the callers' commit is the first moment the row shows.
    const announced = await db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.type, ANNOUNCE_NOTIFICATIONS_JOB),
          eq(jobs.dedupeKey, `${ANNOUNCE_NOTIFICATIONS_JOB}:${owner.id}`),
        ),
      );
    expect(announced).toMatchObject([{ state: "queued", payload: { userId: owner.id } }]);

    // The owner turned limit alerts off: the event is still recorded, nobody is told.
    await owner.caller.notifications.setPreference({
      category: "limits",
      enabled: false,
      sound: false,
    });
    await recordAttemptLimits(
      db,
      {
        workspaceId: workspace,
        provider: "openrouter",
        credentialId: credential,
        outcome: { type: "failure", status: 401, message: "bad key" },
      },
      notifyPort,
    );
    expect((await eventsOf(workspace)).at(-1)?.kind).toBe("credential_expired");
    expect(await owner.caller.notifications.recent()).toHaveLength(1);

    // An archived workspace stays quiet even with alerts on.
    await owner.caller.notifications.setPreference({
      category: "limits",
      enabled: true,
      sound: false,
    });
    await owner.caller.workspaces.create();
    await owner.caller.workspaces.archive({ workspace });
    await recordAttemptLimits(
      db,
      {
        workspaceId: workspace,
        provider: "openrouter",
        credentialId: credential,
        outcome: { type: "success" },
      },
      notifyPort,
    );
    expect((await eventsOf(workspace)).at(-1)?.kind).toBe("credential_restored");
    expect(await owner.caller.notifications.recent()).toHaveLength(1);
  });

  test("listEvents paginates newest first by keyset", async () => {
    const { owner, workspace, credential } = await setup();
    const now = Date.now();
    await db.insert(limitEvents).values(
      Array.from({ length: 5 }, (_, index) => ({
        id: newId(),
        workspaceId: workspace,
        kind: "poll_failed" as const,
        provider: "openrouter",
        providerName: "OpenRouter",
        credentialId: credential,
        credentialName: "Work",
        message: `event ${index}`,
        snapshot: { meters: [] },
        settings: { warnPercent: 80, criticalPercent: 95, lowBalance: 5 },
        // Equal timestamps for the last two exercise the id tiebreak.
        occurredAt: new Date(now - Math.min(index, 3) * 1000),
      })),
    );

    const first = await owner.caller.gateway.limits.listEvents({ workspace, limit: 2 });
    const second = await owner.caller.gateway.limits.listEvents({
      workspace,
      limit: 2,
      cursor: first.nextCursor!,
    });
    const third = await owner.caller.gateway.limits.listEvents({
      workspace,
      limit: 2,
      cursor: second.nextCursor!,
    });
    const ids = [...first.events, ...second.events, ...third.events].map((event) => event.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect(third.nextCursor).toBeNull();
    expect(first.events.map((event) => event.message)).toEqual(["event 0", "event 1"]);
  });

  test("events older than 30 days are pruned", async () => {
    const { workspace, credential } = await setup();
    const base = {
      workspaceId: workspace,
      kind: "poll_failed" as const,
      provider: "openrouter",
      providerName: "OpenRouter",
      credentialId: credential,
      credentialName: "Work",
      snapshot: { meters: [] },
      settings: { warnPercent: 80, criticalPercent: 95, lowBalance: 5 },
    };
    const day = 24 * 3600_000;
    await db.insert(limitEvents).values([
      { ...base, id: newId(), message: "old", occurredAt: new Date(Date.now() - 31 * day) },
      { ...base, id: newId(), message: "recent", occurredAt: new Date(Date.now() - 29 * day) },
    ]);
    await pruneLimitEvents(db);
    expect((await eventsOf(workspace)).map((event) => event.message)).toEqual(["recent"]);
  });
});

describe("budget meter", () => {
  test("setBudget sums the credential's priced completions in the current period", async () => {
    const { owner, workspace, credential, modelId } = await setup();
    const other = await setup();
    const input = { workspaceId: workspace, credentialId: credential, modelId };
    await insertCompletion({ ...input, cost: 1.25 });
    await insertCompletion({ ...input, cost: 0.75 });
    // Outside the day (two days ago) and on another credential: neither counts.
    await insertCompletion({
      ...input,
      cost: 100,
      createdAt: new Date(Date.now() - 2 * 24 * 3600_000),
    });
    await insertCompletion({
      workspaceId: other.workspace,
      credentialId: other.credential,
      modelId: other.modelId,
      cost: 50,
    });

    await owner.caller.gateway.limits.setBudget({
      workspace,
      credential,
      budget: { amount: 4, period: "day" },
    });
    const row = await limitRow(credential);
    expect(row.meters).toMatchObject([{ id: "budget", used: 2, limit: 4, source: "metered" }]);
    expect(row.budgetResetsAt!.getTime()).toBeGreaterThan(Date.now());
  });

  test("a period with an unpriced completion has no meter; clearing the budget removes it", async () => {
    const { owner, workspace, credential, modelId } = await setup();
    const input = { workspaceId: workspace, credentialId: credential, modelId };
    await insertCompletion({ ...input, cost: 1 });
    await insertCompletion({ ...input, cost: null });
    await owner.caller.gateway.limits.setBudget({
      workspace,
      credential,
      budget: { amount: 4, period: "day" },
    });
    expect((await limitRow(credential)).meters).toEqual([]);

    await db.delete(chatCompletions).where(eq(chatCompletions.credentialId, credential));
    await insertCompletion({ ...input, cost: 1 });
    await owner.caller.gateway.limits.setBudget({
      workspace,
      credential,
      budget: { amount: 4, period: "day" },
    });
    expect((await limitRow(credential)).meters).toMatchObject([{ id: "budget", used: 1 }]);

    await owner.caller.gateway.limits.setBudget({ workspace, credential, budget: null });
    const row = await limitRow(credential);
    expect(row.meters).toEqual([]);
    expect(row.budgetResetsAt).toBeNull();
    await expect(
      owner.caller.gateway.limits.setBudget({
        workspace,
        credential,
        budget: { amount: 0, period: "day" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("the pending flag recomputes the meter, fires thresholds, and clears itself", async () => {
    const { owner, workspace, credential, modelId } = await setup();
    await owner.caller.gateway.limits.setBudget({
      workspace,
      credential,
      budget: { amount: 10, period: "month" },
    });
    await insertCompletion({ workspaceId: workspace, credentialId: credential, modelId, cost: 9 });
    await db
      .update(credentialLimits)
      .set({ budgetPendingAt: new Date() })
      .where(eq(credentialLimits.credentialId, credential));

    await refreshDueBudgets(db, Date.now());

    const row = await limitRow(credential);
    expect(row.budgetPendingAt).toBeNull();
    expect(row.meters).toMatchObject([{ id: "budget", used: 9, limit: 10 }]);
    expect((await eventsOf(workspace)).map((event) => event.kind)).toEqual(["limit_low"]);
  });

  test("a budget whose period ended rolls over", async () => {
    const { owner, workspace, credential } = await setup();
    await owner.caller.gateway.limits.setBudget({
      workspace,
      credential,
      budget: { amount: 10, period: "day" },
    });
    await db
      .update(credentialLimits)
      .set({ budgetResetsAt: new Date(Date.now() - 1000) })
      .where(eq(credentialLimits.credentialId, credential));

    await refreshDueBudgets(db, Date.now());

    expect((await limitRow(credential)).budgetResetsAt!.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("poll scheduling", () => {
  /** Makes exactly `credentials` due and every other row unscheduled (the test database is shared). */
  async function onlyDue(credentials: string[]) {
    await db
      .update(credentialLimits)
      .set({ nextPollAt: null })
      .where(notInArray(credentialLimits.credentialId, credentials));
    await db
      .update(credentialLimits)
      .set({ nextPollAt: new Date(Date.now() - 1000), passiveAt: null })
      .where(inArray(credentialLimits.credentialId, credentials));
  }

  test("concurrent claims never take the same credential, and a leased row is not claimed again", async () => {
    const fixtures = await Promise.all(Array.from({ length: 6 }, () => setup()));
    const ids = fixtures.map((fixture) => fixture.credential);
    await onlyDue(ids);
    const deps = { db, secrets: services.secrets };

    const [a, b] = await Promise.all([
      claimDuePolls(deps, Date.now()),
      claimDuePolls(deps, Date.now()),
    ]);
    const claimed = [...a, ...b].map((target) => target.credentialId);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect([...claimed].sort()).toEqual([...ids].sort());
    expect([...a, ...b][0]).toMatchObject({
      provider: { npm: "@openrouter/ai-sdk-provider" },
      env: ["OPENROUTER_API_KEY"],
      values: { OPENROUTER_API_KEY: "sk-or-0001" },
    });

    expect(await claimDuePolls(deps, Date.now())).toEqual([]);
    for (const id of ids)
      expect((await limitRow(id)).nextPollAt!.getTime()).toBeGreaterThan(Date.now());
  });

  test("a row another transaction holds is skipped, not waited on", async () => {
    const [first, second] = await Promise.all([setup(), setup()]);
    await onlyDue([first.credential, second.credential]);

    await db.transaction(async (tx) => {
      await tx
        .select()
        .from(credentialLimits)
        .where(eq(credentialLimits.credentialId, first.credential))
        .for("update");
      const claimed = await claimDuePolls({ db, secrets: services.secrets }, Date.now());
      expect(claimed.map((target) => target.credentialId)).toEqual([second.credential]);
    });
  });

  test("disabled credentials and fresh passive data are rescheduled, not polled", async () => {
    const { owner, workspace, credential } = await setup();
    const fresh = await setup();
    await onlyDue([credential, fresh.credential]);
    await db
      .update(workspaceCredentials)
      .set({ enabled: false })
      .where(eq(workspaceCredentials.id, credential));
    await db
      .update(credentialLimits)
      .set({ passiveAt: new Date() })
      .where(eq(credentialLimits.credentialId, fresh.credential));

    expect(await claimDuePolls({ db, secrets: services.secrets }, Date.now())).toEqual([]);
    expect((await limitRow(credential)).nextPollAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await limitRow(fresh.credential)).nextPollAt!.getTime()).toBeGreaterThan(Date.now());
    void owner;
    void workspace;
  });

  test("a scheduled poll stores meters and the next poll time", async () => {
    const { workspace, credential } = await setup();
    await onlyDue([credential]);
    const calls = stubOpenRouter();

    const result = await runLimitsPoll(pollDeps());

    expect(result.polled).toBe(1);
    expect(calls).toEqual(["https://openrouter.ai/api/v1/key"]);
    const row = await limitRow(credential);
    expect(row.polledAt).not.toBeNull();
    expect(row.pollFailures).toBe(0);
    expect(row.meters).toMatchObject([
      { id: "openrouter:key", limit: 30, used: 10, source: "poll" },
    ]);
    expect(row.nextPollAt!.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect(await eventsOf(workspace)).toEqual([]);
  });

  test("poll failures back off, fire one poll_failed per streak, and 401 expires the credential", async () => {
    const { workspace, credential } = await setup();
    await onlyDue([credential]);
    stubOpenRouter(503);
    await runLimitsPoll(pollDeps());
    let row = await limitRow(credential);
    expect(row.pollFailures).toBe(1);
    expect(row.pollError).toMatchObject({ status: 503 });
    expect(row.nextPollAt!.getTime()).toBeGreaterThan(Date.now() + pollBackoffMs(1) - 5000);

    await onlyDue([credential]);
    await runLimitsPoll(pollDeps());
    expect((await limitRow(credential)).pollFailures).toBe(2);
    expect((await eventsOf(workspace)).map((event) => event.kind)).toEqual(["poll_failed"]);

    stubOpenRouter(401);
    await onlyDue([credential]);
    await runLimitsPoll(pollDeps());
    row = await limitRow(credential);
    expect(row.expiredAt).not.toBeNull();
    expect((await eventsOf(workspace)).map((event) => event.kind)).toEqual([
      "poll_failed",
      "credential_expired",
    ]);

    stubOpenRouter();
    await onlyDue([credential]);
    await runLimitsPoll(pollDeps());
    expect((await limitRow(credential)).expiredAt).toBeNull();
    expect((await eventsOf(workspace)).map((event) => event.kind)).toEqual([
      "poll_failed",
      "credential_expired",
      "credential_restored",
    ]);
  });

  test("owner refresh polls now and is rate-limited to once a minute", async () => {
    const { owner, workspace, credential } = await setup();
    const calls = stubOpenRouter();

    await owner.caller.gateway.limits.refresh({ workspace, credential });
    expect(calls).toHaveLength(1);
    expect((await limitRow(credential)).meters).toMatchObject([{ id: "openrouter:key" }]);

    await expect(
      owner.caller.gateway.limits.refresh({ workspace, credential }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    await expect(
      claimRefresh(
        { db, secrets: services.secrets },
        { workspaceId: workspace, credentialId: credential },
        Date.now(),
      ),
    ).rejects.toMatchObject({ reason: "too_soon" });
    expect(calls).toHaveLength(1);
  });

  test("backoff doubles from five minutes up to an hour", () => {
    expect([1, 2, 3, 4, 5, 9].map((failures) => pollBackoffMs(failures) / 60_000)).toEqual([
      5, 10, 20, 40, 60, 60,
    ]);
  });
});
