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
 * Embeddings surface against a fake OpenAI-compatible upstream: `/v1/embeddings` answers
 * deterministic vectors ([input length, index, 0.5]) keyed by the credential API key, so batch
 * order, failover settlement, capture content, and listing exclusion are checked on stored rows.
 */
type Behaviour = { kind: "ok" } | { kind: "error"; status: number; body: string };
const behaviours = new Map<string, Behaviour>();
const hits = new Map<string, number>();
let upstream: Server<undefined>;
let app: ReturnType<typeof createApp>;
let db: Database;

function embeddingsJson(values: string[]) {
  return {
    object: "list",
    data: values.map((value, index) => ({
      object: "embedding",
      index,
      embedding: [value.length, index, 0.5],
    })),
    model: "upstream-embedding-model",
    usage: {
      prompt_tokens: values.reduce((sum, value) => sum + value.length, 0),
      total_tokens: values.reduce((sum, value) => sum + value.length, 0),
    },
  };
}

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      hits.set(key, (hits.get(key) ?? 0) + 1);
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/embeddings")) {
        return Response.json({ error: { message: "not found" } }, { status: 404 });
      }
      const body = (await request.json()) as { input?: string | string[] };
      const behaviour = behaviours.get(key) ?? { kind: "error", status: 401, body: "{}" };
      if (behaviour.kind === "error") {
        return new Response(behaviour.body, {
          status: behaviour.status,
          headers: { "content-type": "application/json" },
        });
      }
      const values = Array.isArray(body.input) ? body.input : [body.input ?? ""];
      return Response.json(embeddingsJson(values));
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

function model(slug: string, type: "chat" | "embedding"): ImportModel {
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
  embedSlug: string;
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

/** A workspace whose provider `p` offers one embedding and one chat model to the fake upstream. */
async function setupWorkspace(
  credentials: Behaviour[],
  options: { capture?: { recordInputs: boolean; recordOutputs: boolean } } = {},
): Promise<Setup> {
  const owner = await signedIn();
  const { id: workspace } = await owner.caller.workspaces.create();
  const embedSlug = `emb-${crypto.randomUUID()}`;
  const chatSlug = `chat-${crypto.randomUUID()}`;
  await owner.caller.gateway.providers.import({
    workspace,
    provider: {
      slug: "p",
      name: "Fake",
      npm: "@ai-sdk/openai-compatible",
      env: ["API_KEY"],
      api: `http://127.0.0.1:${upstream.port}/v1`,
    },
    models: [model(embedSlug, "embedding"), model(chatSlug, "chat")],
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
  return { owner, workspace, embedSlug, chatSlug, keys, credentialIds, apiKey, seed };
}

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
  const seed = blobSeed;
  const capsuleKey = await openCapsule({
    seed,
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

let blobSeed: Uint8Array;

test("Playground batches share routing and refuse unsupported dimensions without extra usage", async () => {
  const { owner, workspace, embedSlug } = await setupWorkspace([{ kind: "ok" }]);
  const api = owner.caller.gateway.playground;
  expect(await api.list({ workspace })).toContainEqual({
    operation: "embeddings",
    models: [embedSlug],
  });
  const body = { model: embedSlug, input: ["a", "bb"] };
  expect(await api.embeddings({ workspace, body })).toMatchObject({
    saved: true,
    status: 200,
    body: { data: [{ embedding: [1, 0, 0.5] }, { embedding: [2, 1, 0.5] }] },
  });
  expect(await api.embeddings({ workspace, body: { ...body, dimensions: 2 } })).toMatchObject({
    status: 400,
    body: { error: { message: expect.stringContaining("2-dimension") } },
  });
  expect(await api.history({ workspace })).toMatchObject([
    { request: { operation: "embeddings", body }, result: { status: 200 } },
  ]);
  expect(await owner.caller.usage.generations({ workspace })).toMatchObject([
    { kind: "embedding" },
  ]);
});

test("Cloud sessions bound history and keep prior runs when the newest response cannot be saved", async () => {
  const { owner, workspace, embedSlug } = await setupWorkspace([{ kind: "ok" }]);
  const api = owner.caller.gateway.playground;
  const run = (input: string | string[]) =>
    api.embeddings({ workspace, body: { model: embedSlug, input } });
  for (let i = 0; i < 31; i++) await run(`text ${i}`);
  const history = await api.history({ workspace });
  expect(history).toHaveLength(30);
  expect(history[0]?.request.body).toMatchObject({ input: "text 30" });
  expect(history.at(-1)?.request.body).toMatchObject({ input: "text 1" });
  const other = await owner.caller.workspaces.create();
  expect(await api.history({ workspace: other.id })).toEqual([]);
  const oversized = await run(Array(16).fill("x".repeat(100_000)));
  expect(oversized).toMatchObject({ status: 200, saved: false });
  expect(await api.history({ workspace })).toEqual(history);
});

describe("POST /api/openai/v1/embeddings", () => {
  test("batch embeddings return in order with usage and settle one embedding-kind row", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);
    const response = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: setup.embedSlug,
      input: ["a", "bb", "ccc"],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ index: number; embedding: number[] }>;
      usage: { prompt_tokens: number; total_tokens: number };
      model: string;
    };
    expect(body.model).toBe(setup.embedSlug);
    expect(body.data.map((entry) => entry.index)).toEqual([0, 1, 2]);
    expect(body.data.map((entry) => entry.embedding)).toEqual([
      [1, 0, 0.5],
      [2, 1, 0.5],
      [3, 2, 0.5],
    ]);
    expect(body.usage).toEqual({ prompt_tokens: 6, total_tokens: 6 });

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "embedding",
      promptTokens: 6,
      completionTokens: 0,
      finishReason: "stop",
      provider: "p",
    });
    // Priced on input tokens at the offer's input rate (6 × $0.000001).
    expect(rows[0]?.cost).toBeCloseTo(0.000006, 12);
    expect(hits.get(setup.keys[0]!)).toBe(1);

    const generations = await setup.owner.caller.usage.generations({ workspace: setup.workspace });
    expect(generations).toHaveLength(1);
    expect(generations[0]?.kind).toBe("embedding");
  });

  test("base64 encoding decodes to the same float vectors", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);
    const floats = await (
      await post("/api/openai/v1/embeddings", setup.apiKey.key, {
        model: setup.embedSlug,
        input: ["abcd", "xy"],
      })
    ).json();
    const encoded = await (
      await post("/api/openai/v1/embeddings", setup.apiKey.key, {
        model: setup.embedSlug,
        input: ["abcd", "xy"],
        encoding_format: "base64",
      })
    ).json();
    const floatBody = floats as { data: Array<{ embedding: number[] }> };
    const floatVectors = floatBody.data.map((entry) => entry.embedding);
    const encodedBody = encoded as { data: Array<{ embedding: string }> };
    const decoded = encodedBody.data.map((entry) => {
      const bytes = Buffer.from(entry.embedding, "base64");
      return [...bytes].length
        ? Array.from({ length: bytes.length / 4 }, (_, i) => bytes.readFloatLE(i * 4))
        : [];
    });
    expect(decoded).toEqual(floatVectors);
  });

  test("auth, unknown-model, schema-bound, and wrong-type errors map to 401/404/400 without upstream contact", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);

    const unauthenticated = await app.fetch(
      new Request("http://localhost/api/openai/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: setup.embedSlug, input: "a" }),
      }),
    );
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ error: { code: 401 } });

    const unknown = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: "author/nope",
      input: "a",
    });
    expect(unknown.status).toBe(404);

    const emptyInput = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: setup.embedSlug,
      input: [],
    });
    expect(emptyInput.status).toBe(400);

    const tooMany = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: setup.embedSlug,
      input: Array(2049).fill("x"),
    });
    expect(tooMany.status).toBe(400);

    // Wrong surface for the type, both directions: explicit 400, no upstream contact.
    const chatAsEmbedding = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: setup.chatSlug,
      input: "a",
    });
    expect(chatAsEmbedding.status).toBe(400);
    expect(await chatAsEmbedding.json()).toMatchObject({
      error: { message: expect.stringContaining("chat model") },
    });

    const embeddingAsChat = await post("/api/openai/v1/chat/completions", setup.apiKey.key, {
      model: setup.embedSlug,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(embeddingAsChat.status).toBe(400);
    expect(await embeddingAsChat.json()).toMatchObject({
      error: { message: expect.stringContaining("embedding model") },
    });

    expect(hits.get(setup.keys[0]!)).toBeUndefined();
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(0);
  });

  test("a failed first offer fails over and settles exactly one row for the winner", async () => {
    const setup = await setupWorkspace([
      { kind: "error", status: 503, body: JSON.stringify({ error: { message: "down" } }) },
      { kind: "ok" },
    ]);
    await fillFirst(setup, setup.credentialIds[0]!);
    const response = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: setup.embedSlug,
      input: ["alpha", "beta"],
    });
    expect(response.status).toBe(200);
    await response.json();
    expect(hits.get(setup.keys[0]!)).toBe(1);
    expect(hits.get(setup.keys[1]!)).toBe(1);

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "embedding",
      promptTokens: 9,
      credentialId: setup.credentialIds[1],
    });
  });

  test("unhonored dimensions answer an explicit capability 400 and settle nothing", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);
    const response = await post("/api/openai/v1/embeddings", setup.apiKey.key, {
      model: setup.embedSlug,
      input: "a",
      dimensions: 2,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: expect.stringContaining("2-dimension") },
    });
    expect(hits.get(setup.keys[0]!)).toBe(1);
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(0);
  });

  test("chat listings exclude embedding models", async () => {
    const setup = await setupWorkspace([{ kind: "ok" }]);
    const listed = await get("/api/openai/v1/models", setup.apiKey.key);
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { data: Array<{ id: string }> };
    const ids = listedBody.data.map((entry) => entry.id);
    expect(ids).toContain(setup.chatSlug);
    expect(ids).not.toContain(setup.embedSlug);

    const anthropicListed = await app.fetch(
      new Request("http://localhost/api/anthropic/v1/models", {
        headers: { "x-api-key": setup.apiKey.key },
      }),
    );
    const anthropicBody = (await anthropicListed.json()) as { data: Array<{ id: string }> };
    const anthropicIds = anthropicBody.data.map((entry) => entry.id);
    expect(anthropicIds).toContain(setup.chatSlug);
    expect(anthropicIds).not.toContain(setup.embedSlug);

    const available = await setup.owner.caller.gateway.models.available({
      workspace: setup.workspace,
    });
    const availableSlugs = available.map((entry) => entry.slug);
    expect(availableSlugs).toContain(setup.chatSlug);
    expect(availableSlugs).not.toContain(setup.embedSlug);

    // An embedding model cannot become the workspace default chat model.
    await expect(
      setup.owner.caller.gateway.models.setDefaultModel({
        workspace: setup.workspace,
        model: setup.embedSlug,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("opted-in capture seals full inputs and complete vectors; flags off store fingerprints only", async () => {
    const on = await setupWorkspace([{ kind: "ok" }], {
      capture: { recordInputs: true, recordOutputs: true },
    });
    blobSeed = on.seed!;
    const onResponse = await post("/api/openai/v1/embeddings", on.apiKey.key, {
      model: on.embedSlug,
      input: ["alpha", "beta"],
    });
    expect(onResponse.status).toBe(200);
    const onBody = await onResponse.json();
    const [onRow] = await db
      .select()
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, on.workspace));
    expect(onRow?.status).toBe("ok");
    expect(onRow?.paramsBlobId).not.toBeNull();
    expect(onRow?.outputNodeId).not.toBeNull();

    // The captured request holds the full sealed inputs…
    expect(await openBlob(onRow!.paramsBlobId!)).toEqual({
      model: on.embedSlug,
      input: ["alpha", "beta"],
    });
    // …and the complete served vectors in the requested encoding, untruncated.
    const [outputNode] = await db
      .select()
      .from(telemetryNodes)
      .where(eq(telemetryNodes.id, onRow!.outputNodeId!));
    expect(await openBlob(outputNode!.blobId)).toEqual(onBody);

    const off = await setupWorkspace([{ kind: "ok" }], {
      capture: { recordInputs: false, recordOutputs: false },
    });
    const offResponse = await post("/api/openai/v1/embeddings", off.apiKey.key, {
      model: off.embedSlug,
      input: ["alpha", "beta"],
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
