import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { DEFAULT_PROVIDER_ROUTING, DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";
import { eq } from "drizzle-orm";
import {
  decodeCapsule,
  generateEncryptionKeyPair,
  openCapsule,
  openWithCapsule,
  toBase64Url,
} from "radium-crypto";
import type { Server } from "bun";

import { newId } from "platform/db/id";
import { chats } from "platform/db/schema/chats";
import { authorizeChat } from "chatroom/chats/access";
import { buildChatTools } from "chatroom/tools/runtime";
import { virtualCommand } from "contracts/gateway/playground";
import { e2eeWorkspaceEpochs } from "platform/db/schema/e2ee";
import { chatCompletions } from "gateway/db/schema/gateway";
import {
  telemetryBlobs,
  telemetryNodes,
  telemetryRequests,
} from "observability/db/schema/telemetry";
import { workspaces } from "platform/db/schema/workspaces";
import { createApp } from "../http/app";
import type { Database } from "platform/ports/types";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { appRouter } from "../trpc/router";

/**
 * Decisions/extractions surfaces against a fake OpenRouter alpha upstream: typed answers,
 * refusals, settlement, capture content, and listing exclusion are checked on stored rows.
 */
type Behaviour = { kind: "ok" } | { kind: "error"; status: number; body: string };
const behaviours = new Map<string, Behaviour>();
const hits = new Map<string, number>();
let upstream: Server<undefined>;
let app: ReturnType<typeof createApp>;
let db: Database;
let blobSeed: Uint8Array;

function decisionsJson(body: {
  questions?: Record<string, { type: string; criteria?: Record<string, unknown> | unknown[] }>;
  model?: string;
}) {
  const answers: Record<string, unknown> = {};
  for (const [key, question] of Object.entries(body.questions ?? {})) {
    if (key === "refused_q") {
      answers[key] = { type: "refusal" };
    } else if (question.type === "noul") {
      answers[key] = { type: "noul", noul: 0.96 };
    } else if (question.type === "choice") {
      const [first] = Object.keys((question.criteria as Record<string, unknown> | undefined) ?? {});
      answers[key] = {
        type: "choice",
        choice: first ?? "payments",
        probabilities: { [first ?? "payments"]: 0.84 },
        confidence: 0.75,
      };
    } else if (question.type === "score") {
      answers[key] = {
        type: "score",
        score: 1.99,
        probabilities: { "0": 0.01, "2": 0.99 },
        legend: { "2": "Blocking revenue right now" },
      };
    } else if (question.type === "box") {
      answers[key] = { type: "box", box: { top: 0.1, bottom: 0.4, left: 0.2, right: 0.5 } };
    }
  }
  return {
    id: "gen-dec-upstream",
    model: `${body.model ?? "unknown"}-dated`,
    provider: "TypeSafe",
    answers,
    usage: { input_tokens: 476, output_tokens: 70, cost: 0.00002 },
  };
}

function extractionsJson(body: { fields?: Record<string, { type: string }>; model?: string }) {
  const answers: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(body.fields ?? {})) {
    if (key === "missing") {
      answers[key] = { type: "text", value: null, guess: "INV-2291", p_null: 0.9 };
    } else if (field.type === "estimate") {
      answers[key] = { type: "estimate", value: 30, mean: 29.5, median: 30, p10: 21, p90: 38 };
    } else if (field.type === "number") {
      answers[key] = { type: "number", value: 1080, confidence: 0.9999, p_null: 0.0001 };
    } else if (field.type === "list") {
      answers[key] = { type: "list", value: ["Dana Ruiz", "Priya Shah"], confidence: 0.9999 };
    } else {
      answers[key] = {
        type: "text",
        value: "INV-2291",
        confidence: 1,
        span: [0, 8],
        p_null: 0.001,
      };
    }
  }
  return {
    id: "gen-dec-upstream",
    model: body.model ?? "unknown",
    provider: "Cloudflare",
    truncated: false,
    answers,
    usage: { input_tokens: 655, output_tokens: 0, cost: 0.0000655 },
  };
}

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      hits.set(key, (hits.get(key) ?? 0) + 1);
      const url = new URL(request.url);
      const isDecisions = url.pathname.endsWith("/alpha/decisions");
      const isExtractions = url.pathname.endsWith("/alpha/extractions");
      if (request.method !== "POST" || (!isDecisions && !isExtractions)) {
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      const body = (await request.json()) as Parameters<typeof decisionsJson>[0];
      const behaviour = behaviours.get(key) ?? { kind: "error", status: 401, body: "{}" };
      if (behaviour.kind === "error") {
        return new Response(behaviour.body, {
          status: behaviour.status,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json(isDecisions ? decisionsJson(body) : extractionsJson(body));
    },
  });
  db = (await getTestServices()).ports.db;
  app = createApp(getTestServices);
});

afterAll(() => upstream.stop(true));

async function signedIn() {
  const created = await createTestUser();
  return {
    id: created.id,
    email: created.email,
    caller: appRouter.createCaller(await createTestContext(created.headers)),
  };
}

function model(slug: string, type: "chat" | "decisions"): ImportModel {
  return {
    global: {
      name: slug,
      slug,
      launch_date: Date.UTC(2026, 0, 1),
      type,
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

type Setup = {
  owner: Awaited<ReturnType<typeof signedIn>>;
  workspace: string;
  decisionsSlug: string;
  chatSlug: string;
  keys: string[];
  credentialIds: string[];
  apiKey: { id: string; key: string };
  seed?: Uint8Array;
};

/** Gives the workspace a real owner key of epoch 1 whose seed the test holds. */
async function ownerKey(workspace: string, ownerId: string) {
  const owner = await generateEncryptionKeyPair();
  const member = await generateEncryptionKeyPair();
  await db.insert(e2eeWorkspaceEpochs).values({
    id: newId(),
    workspaceId: workspace,
    epoch: 1,
    suite: 1,
    memberKeyId: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    memberPublicKey: Buffer.from(member.publicKey),
    ownerKeyId: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    ownerPublicKey: Buffer.from(owner.publicKey),
    createdBy: ownerId,
  });
  await db.update(workspaces).set({ keyEpoch: 1 }).where(eq(workspaces.id, workspace));
  return owner.seed;
}

/** A workspace whose OpenRouter provider `p` offers one decisions and one chat model. */
async function setupWorkspace(
  credentials: Behaviour[],
  options: { capture?: { recordInputs: boolean; recordOutputs: boolean } } = {},
): Promise<Setup> {
  const owner = await signedIn();
  const { id: workspace } = await owner.caller.workspaces.create();
  const decisionsSlug = `dec-${crypto.randomUUID()}`;
  const chatSlug = `chat-${crypto.randomUUID()}`;
  await owner.caller.gateway.providers.import({
    workspace,
    provider: {
      slug: "p",
      name: "Fake",
      npm: "@openrouter/ai-sdk-provider",
      env: ["API_KEY"],
      api: `http://127.0.0.1:${upstream.port}/api/v1`,
    },
    models: [model(decisionsSlug, "decisions"), model(chatSlug, "chat")],
  });
  const keys: string[] = [];
  const credentialIds: string[] = [];
  for (const behaviour of credentials) {
    const key = `sk-${crypto.randomUUID()}`;
    behaviours.set(key, behaviour);
    keys.push(key);
    const { id } = await owner.caller.gateway.credentials.create({
      workspace,
      provider: "p",
      values: { API_KEY: key },
    });
    credentialIds.push(id);
  }
  const apiKey = await owner.caller.gateway.keys.create({ workspace, name: "test" });
  const seed = options.capture ? await ownerKey(workspace, owner.id) : undefined;
  if (options.capture) {
    await owner.caller.telemetry.setSettings({
      workspace,
      enabled: true,
      recordInputs: options.capture.recordInputs,
      recordOutputs: options.capture.recordOutputs,
    });
  }
  return { owner, workspace, decisionsSlug, chatSlug, keys, credentialIds, apiKey, seed };
}

test("a member's private connector call stays private and Radium can be disabled per chat", async () => {
  const { workspace, owner, chatSlug, decisionsSlug } = await setupWorkspace([{ kind: "ok" }], {
    capture: { recordInputs: true, recordOutputs: true },
  });
  const member = await signedIn();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  const chatId = newId();
  await db.insert(chats).values({
    id: chatId,
    workspaceId: workspace,
    userId: member.id,
    scope: "personal",
    e2eeId: newId(),
    keyEpoch: 1,
  });
  const { chatroom } = await getTestServices();
  async function turn() {
    const access = await authorizeChat(db, chatId, member.id);
    if (!access) throw new Error("Chat missing");
    return buildChatTools(chatroom.deps, {
      ...access,
      userId: member.id,
      model: { slug: chatSlug },
      systemPrompt: true,
      approvals: new Map(),
      dashboards: { replyId: "reply", messages: [], opened: [], htmlView: false },
    });
  }
  const enabled = await turn();
  const command = virtualCommand({
    operation: "decisions",
    body: { model: decisionsSlug, state: "private", questions: { ok: { type: "noul" } } },
  });
  const run = enabled.tools.radium_bash?.execute;
  if (!run) throw new Error("Missing Radium tool");
  expect(
    await run({ command }, { toolCallId: "1", messages: [], context: undefined }),
  ).toMatchObject({ answers: { ok: { type: "noul" } } });
  expect(enabled.codeModeInstructions).toContain("radium");
  await enabled.close();
  const captured = await db
    .select()
    .from(telemetryRequests)
    .where(eq(telemetryRequests.workspaceId, workspace));
  expect(captured).toMatchObject([{ chatId, userId: member.id }]);
  expect((await owner.caller.telemetry.listRequests({ workspace })).page).toEqual([]);
  await member.caller.tools.setChatTools({
    chatId,
    selection: { builtinToolSets: ["question", "code_interpreter"], mcpServers: [] },
  });
  const disabled = await turn();
  expect(disabled.tools.radium_bash).toBeUndefined();
  expect(disabled.codeModeInstructions).not.toContain("radium");
  await disabled.close();
});

test("Playground enforces ownership and routability, captures by workspace and settles once", async () => {
  for (const enabled of [true, false]) {
    const { owner, workspace, decisionsSlug, keys } = await setupWorkspace(
      [{ kind: "ok" }],
      enabled ? { capture: { recordInputs: true, recordOutputs: true } } : {},
    );
    const member = await signedIn();
    await owner.caller.workspaces.addMember({ workspace, email: member.email });
    const input = {
      workspace,
      body: { model: decisionsSlug, state: "test", questions: { ok: { type: "noul" as const } } },
    };
    await expect(member.caller.gateway.playground.decisions(input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(hits.get(keys[0]!)).toBeUndefined();
    const api = owner.caller.gateway.playground;
    expect(await api.decisions({ ...input, temporary: enabled })).toMatchObject({
      saved: !enabled,
      status: 200,
      body: { answers: { ok: { type: "noul" } } },
    });
    const history = await api.history({ workspace });
    expect(history).toHaveLength(enabled ? 0 : 1);
    await expect(member.caller.gateway.playground.history({ workspace })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    if (!enabled) {
      const entry = history[0]!;
      expect(entry.request.body).toEqual(input.body);
      await expect(
        member.caller.gateway.playground.remove({ workspace, id: entry.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await api.history({ workspace })).toEqual(history);
      await api.remove({ workspace, id: entry.id });
      expect(await api.history({ workspace })).toEqual([]);
    }
    const requests = await db
      .select()
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, workspace));
    expect(requests).toHaveLength(enabled ? 1 : 0);
    if (enabled) expect(requests[0]).toMatchObject({ userId: owner.id });
    await owner.caller.gateway.providers.remove({ workspace, slug: "p" });
    expect(await api.list({ workspace })).toContainEqual({ operation: "decisions", models: [] });
    expect((await api.decisions(input)).status).toBeGreaterThanOrEqual(400);
    expect(await owner.caller.usage.generations({ workspace })).toMatchObject([
      { kind: "decisions" },
    ]);
  }
});

test("Playground extractions share the decisions models and settle once", async () => {
  const { owner, workspace, decisionsSlug } = await setupWorkspace([{ kind: "ok" }]);
  const member = await signedIn();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  const api = owner.caller.gateway.playground;
  const body = {
    model: decisionsSlug,
    state: "Please pay invoice INV-2291",
    fields: { invoice: { type: "text" as const } },
  };
  await expect(
    member.caller.gateway.playground.extractions({ workspace, body }),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await api.list({ workspace })).toContainEqual({
    operation: "extractions",
    models: [decisionsSlug],
  });
  expect(await api.extractions({ workspace, body })).toMatchObject({
    saved: true,
    status: 200,
    body: { answers: { invoice: { type: "text", value: "INV-2291" } } },
  });
  expect(await owner.caller.usage.generations({ workspace })).toMatchObject([
    { kind: "decisions" },
  ]);
});

async function fillFirst(setup: Setup, firstCredential: string) {
  await setup.owner.caller.gateway.routing.setSettings({
    workspace: setup.workspace,
    settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first" },
  });
  await setup.owner.caller.gateway.routing.setProviderRouting({
    workspace: setup.workspace,
    provider: "p",
    routing: DEFAULT_PROVIDER_ROUTING,
    credentials: [{ credential: firstCredential, priority: 1, weight: 1 }],
  });
}

function post(path: string, apiKey: string, body: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function get(path: string, apiKey: string) {
  return app.fetch(
    new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${apiKey}` } }),
  );
}

async function completionsOf(apiKeyId: string) {
  return await db.select().from(chatCompletions).where(eq(chatCompletions.apiKeyId, apiKeyId));
}

/** Opens a sealed blob with the owner seed under the documented AAD. */
async function openBlob(blobId: string) {
  const [blob] = await db.select().from(telemetryBlobs).where(eq(telemetryBlobs.id, blobId));
  if (!blob?.sealedCapsule || !blob.sealedEnvelope || !blob.sealedRequestId) {
    throw new Error("Blob is not sealed");
  }
  const capsuleKey = await openCapsule({
    seed: blobSeed,
    capsule: decodeCapsule(new Uint8Array(blob.sealedCapsule)),
    aad: {
      table: "telemetry_capsules",
      workspace: blob.workspaceId,
      parent: blob.sealedRequestId,
      record: blob.sealedRequestId,
      field: "capsule",
    },
  });
  const plaintext = await openWithCapsule({
    capsuleKey,
    envelope: new Uint8Array(blob.sealedEnvelope),
    aad: {
      table: "telemetry_blobs",
      workspace: blob.workspaceId,
      parent: blob.sealedRequestId,
      record: blob.hash,
      field: "content",
    },
    pad: "content",
  });
  const payload = JSON.parse(new TextDecoder().decode(plaintext)) as { content: string };
  return JSON.parse(payload.content) as unknown;
}

const ticketBody = (setup: Setup) => ({
  model: setup.decisionsSlug,
  state: { ticket: "My checkout page shows a blank screen after I click Pay." },
  questions: {
    is_bug: {
      type: "noul",
      instructions: "Is the customer reporting a software defect?",
      criteria: {
        true: "The customer describes broken or unexpected product behavior.",
        false: "The customer is asking a question or requesting a feature.",
      },
    },
    team: {
      type: "choice",
      instructions: "Which team should own this ticket?",
      criteria: { payments: "Checkout, billing, or payment processing issues." },
    },
    refused_q: { type: "noul", instructions: "A question the upstream declines." },
  },
});

describe("POST /api/gateway/v1/decisions and /extractions", () => {
  test("decisions answers arrive typed with the refusal intact and settle one decisions row", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);
    const response = await post("/api/gateway/v1/decisions", setup.apiKey.key, ticketBody(setup));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      answers: Record<string, Record<string, unknown>>;
      usage: { input_tokens: number; output_tokens: number; cost?: number };
      provider: string;
    };
    expect(body.answers.is_bug).toEqual({ type: "noul", noul: 0.96 });
    expect(body.answers.team).toMatchObject({ type: "choice", choice: "payments" });
    expect(body.answers.refused_q).toEqual({ type: "refusal" });
    expect(body.provider).toBe("TypeSafe");
    expect(body.usage.cost).toBe(0.00002);

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "decisions",
      promptTokens: 476,
      completionTokens: 70,
      finishReason: "stop",
      provider: "p",
    });
    // Reported upstream cost wins over the catalogue estimate.
    expect(rows[0]?.cost).toBeCloseTo(0.00002, 12);
    expect(hits.get(setup.keys[0]!)).toBe(1);

    const generations = await setup.owner.caller.usage.generations({ workspace: setup.workspace });
    expect(generations).toHaveLength(1);
    expect(generations[0]?.kind).toBe("decisions");
  });

  test("extractions answers carry typed fields, estimates, and nulls", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);
    const response = await post("/api/gateway/v1/extractions", setup.apiKey.key, {
      model: setup.decisionsSlug,
      state: "Invoice INV-2291 issued 2026-09-02, net 30. Total $1080.",
      reference_date: "2026-10-28",
      fields: {
        invoice_number: { type: "text" },
        total: { type: "number", decimals: 2, unit: "USD" },
        days_to_pay: { type: "estimate", min: 0, max: 120, step: 1 },
        missing: { type: "text" },
      },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      answers: Record<string, Record<string, unknown>>;
    };
    expect(body.answers.invoice_number).toMatchObject({ type: "text", value: "INV-2291" });
    expect(body.answers.total).toMatchObject({ type: "number", value: 1080 });
    expect(body.answers.days_to_pay).toMatchObject({
      type: "estimate",
      value: 30,
      mean: 29.5,
    });
    expect(body.answers.missing).toMatchObject({ type: "text", value: null });

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("decisions");
    expect(rows[0]?.cost).toBeCloseTo(0.0000655, 12);
  });

  test("401 precedes body validation; wrong-type models are 400s without upstream contact", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);

    const unauthenticated = await app.fetch(
      new Request("http://localhost/api/gateway/v1/decisions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nope: true }),
      }),
    );
    expect(unauthenticated.status).toBe(401);

    const invalidBody = await post("/api/gateway/v1/decisions", setup.apiKey.key, {
      model: setup.decisionsSlug,
      state: "x",
      questions: {},
    });
    expect(invalidBody.status).toBe(400);

    const chatAsDecisions = await post("/api/gateway/v1/decisions", setup.apiKey.key, {
      ...ticketBody(setup),
      model: setup.chatSlug,
    });
    expect(chatAsDecisions.status).toBe(400);
    expect(await chatAsDecisions.json()).toMatchObject({
      error: { message: expect.stringContaining("chat model") },
    });

    const decisionsAsChat = await post("/api/openai/v1/chat/completions", setup.apiKey.key, {
      model: setup.decisionsSlug,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(decisionsAsChat.status).toBe(400);
    expect(await decisionsAsChat.json()).toMatchObject({
      error: { message: expect.stringContaining("decisions model") },
    });

    const decisionsAsEmbedding = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: setup.decisionsSlug,
      input: "a",
    });
    expect(decisionsAsEmbedding.status).toBe(400);

    expect(hits.get(setup.keys[0]!)).toBeUndefined();
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(0);
  });

  test("a failed first credential fails over and settles exactly one row for the winner", async () => {
    const setup = await setupWorkspace([
      { kind: "error", status: 503, body: JSON.stringify({ error: { message: "down" } }) },
      { kind: "ok" },
    ]);
    await fillFirst(setup, setup.credentialIds[0]!);
    const response = await post("/api/gateway/v1/decisions", setup.apiKey.key, ticketBody(setup));
    expect(response.status).toBe(200);
    await response.json();
    expect(hits.get(setup.keys[0]!)).toBe(1);
    expect(hits.get(setup.keys[1]!)).toBe(1);

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.credentialId).toBe(setup.credentialIds[1]);
  });

  test("decisions models stay out of chat listings and appear in the decisions listing", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);
    const listed = await get("/api/openai/v1/models", setup.apiKey.key);
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { data: Array<{ id: string }> };
    const ids = listedBody.data.map((entry) => entry.id);
    expect(ids).toContain(setup.chatSlug);
    expect(ids).not.toContain(setup.decisionsSlug);

    const available = await setup.owner.caller.gateway.models.available({
      workspace: setup.workspace,
    });
    expect(available.map((entry) => entry.slug)).not.toContain(setup.decisionsSlug);

    const availableDecisions = await setup.owner.caller.gateway.models.availableDecisions({
      workspace: setup.workspace,
    });
    expect(availableDecisions.map((entry) => entry.slug)).toContain(setup.decisionsSlug);
  });

  test("opted-in capture seals full state, assets, and answers; flags off store fingerprints only", async () => {
    const asset = { type: "image", format: "png", data_base64: "aGVsbG8td29ybGQ=" };
    const on = await setupWorkspace([{ kind: "ok" }], {
      capture: { recordInputs: true, recordOutputs: true },
    });
    blobSeed = on.seed!;
    const onBody = {
      ...ticketBody(on),
      state: { ticket: "blank checkout", evidence: "screenshot" },
      assets: { screenshot: asset },
    };
    const onResponse = await post("/api/gateway/v1/decisions", on.apiKey.key, onBody);
    expect(onResponse.status).toBe(200);
    await onResponse.json();
    const [onRow] = await db
      .select()
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, on.workspace));
    expect(onRow?.status).toBe("ok");
    expect(onRow?.paramsBlobId).not.toBeNull();
    expect(onRow?.outputNodeId).not.toBeNull();

    // The captured request holds the full sealed state including the complete asset payload.
    expect(await openBlob(onRow!.paramsBlobId!)).toMatchObject({
      model: on.decisionsSlug,
      state: { ticket: "blank checkout", evidence: "screenshot" },
      assets: { screenshot: asset },
    });
    const [outputNode] = await db
      .select()
      .from(telemetryNodes)
      .where(eq(telemetryNodes.id, onRow!.outputNodeId!));
    expect(await openBlob(outputNode!.blobId)).toMatchObject({
      answers: {
        is_bug: { type: "noul", noul: 0.96 },
        refused_q: { type: "refusal" },
      },
      usage: { input_tokens: 476, output_tokens: 70, cost: 0.00002 },
    });

    const off = await setupWorkspace([{ kind: "ok" }], {
      capture: { recordInputs: false, recordOutputs: false },
    });
    const offResponse = await post("/api/gateway/v1/decisions", off.apiKey.key, {
      ...ticketBody(off),
      state: { ticket: "blank checkout", evidence: "screenshot" },
      assets: { screenshot: asset },
    });
    expect(offResponse.status).toBe(200);
    await offResponse.json();
    const [offRow] = await db
      .select()
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, off.workspace));
    expect(offRow?.status).toBe("ok");
    const [paramsBlob] = await db
      .select()
      .from(telemetryBlobs)
      .where(eq(telemetryBlobs.id, offRow!.paramsBlobId!));
    expect(paramsBlob?.sealedEnvelope).toBeNull();
    const [offOutputNode] = await db
      .select()
      .from(telemetryNodes)
      .where(eq(telemetryNodes.id, offRow!.outputNodeId!));
    const [outputBlob] = await db
      .select()
      .from(telemetryBlobs)
      .where(eq(telemetryBlobs.id, offOutputNode!.blobId));
    expect(outputBlob?.sealedEnvelope).toBeNull();
  });
});
