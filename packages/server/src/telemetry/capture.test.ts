import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { Server } from "bun";
import {
  decodeCapsule,
  generateEncryptionKeyPair,
  openCapsule,
  openWithCapsule,
  toBase64Url,
} from "radium-crypto";

import { newId } from "platform/db/id";
import { e2eeWorkspaceEpochs } from "platform/db/schema/e2ee";
import { chats } from "platform/db/schema/chats";
import { jobs } from "platform/db/schema/jobs";
import {
  telemetryBlobs,
  telemetryNodes,
  telemetryRequests,
  telemetrySessions,
} from "observability/db/schema/telemetry";
import { workspaces } from "platform/db/schema/workspaces";
import { createApp } from "../http/app";
import type { Database } from "platform/ports/types";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { type ChatTestUser, createKeyedChat, keyedTeam } from "../test/chats";
import { appRouter } from "../trpc/router";
import { DELIVER_TELEMETRY_JOB, deliverMetadata } from "observability/telemetry/export";

/*
 * Capture end to end: Gateway completions (JSON and SSE) and Chatroom turns against a local
 * OpenAI-compatible upstream, checked on the stored rows. Export destinations receive payloads
 * on a local HTTP receiver.
 */

type Behaviour = { kind: "ok"; text?: string } | { kind: "error"; status: number };
const behaviours = new Map<string, Behaviour>();
let upstream: Server<undefined>;
let receiver: Server<undefined>;
/** Payloads received per path. */
const received = new Map<string, Array<{ headers: Headers; body: OtlpPayload }>>();
let app: ReturnType<typeof createApp>;
let db: Database;

type OtlpPayload = {
  resourceSpans: Array<{
    scopeSpans: Array<{
      spans: Array<{
        attributes: Array<{ key: string; value: Record<string, unknown> }>;
        status: { code: number; message?: string };
      }>;
    }>;
  }>;
};

function completionStream(text: string) {
  const chunk = (delta: object, finish: string | null, usage?: object) =>
    `data: ${JSON.stringify({
      id: "upstream-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "upstream-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`;
  return (
    chunk({ role: "assistant", content: text }, null) +
    chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) +
    "data: [DONE]\n\n"
  );
}

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const body = (await request.json()) as { stream?: boolean };
      const behaviour = behaviours.get(key) ?? { kind: "error", status: 401 };
      if (behaviour.kind === "error") {
        return Response.json(
          { error: { message: "upstream refused: secret detail" } },
          { status: behaviour.status },
        );
      }
      const text = behaviour.text ?? "Hi!";
      if (body.stream) {
        return new Response(completionStream(text), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({
        id: "upstream-1",
        object: "chat.completion",
        created: 1,
        model: "upstream-model",
        choices: [
          { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    },
  });
  receiver = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const list = received.get(path) ?? [];
      list.push({ headers: request.headers, body: (await request.json()) as OtlpPayload });
      received.set(path, list);
      return new Response(null, { status: path.endsWith("/fail") ? 500 : 200 });
    },
  });
  db = (await getTestServices()).ports.db;
  app = createApp(getTestServices);
});

afterAll(() => {
  upstream.stop(true);
  receiver.stop(true);
});

async function signedIn() {
  const created = await createTestUser();
  return { ...created, caller: appRouter.createCaller(await createTestContext(created.headers)) };
}

function model(slug: string): ImportModel {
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

type Caller = ReturnType<typeof appRouter.createCaller>;

/** Routes a fresh model of `workspace` to the fake upstream with one credential. */
async function routeTo(caller: Caller, workspace: string, behaviour: Behaviour) {
  const slug = `m-${crypto.randomUUID()}`;
  await caller.gateway.providers.import({
    workspace,
    provider: {
      slug: "p",
      name: "Fake",
      npm: "@ai-sdk/openai-compatible",
      env: ["API_KEY"],
      api: `http://127.0.0.1:${upstream.port}/v1`,
    },
    models: [model(slug)],
  });
  const key = `sk-${crypto.randomUUID()}`;
  behaviours.set(key, behaviour);
  await caller.gateway.credentials.create({ workspace, provider: "p", values: { API_KEY: key } });
  return slug;
}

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

/**
 * A workspace capturing Gateway traffic (`record` sets both recording flags), routing to the fake
 * upstream, with one Gateway key and (unless `keys: false`) an owner key.
 */
async function gateway(
  options: { record?: boolean; keys?: boolean; behaviour?: Behaviour; capture?: boolean } = {},
) {
  const [owner, member, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  const slug = await routeTo(owner.caller, workspace, options.behaviour ?? { kind: "ok" });
  const apiKey = await owner.caller.gateway.keys.create({ workspace, name: "test" });
  const seed = options.keys === false ? undefined : await ownerKey(workspace, owner.id);
  await owner.caller.telemetry.setSettings({
    workspace,
    enabled: options.capture ?? true,
    recordInputs: options.record ?? true,
    recordOutputs: options.record ?? true,
  });
  return { owner, member, stranger, workspace, slug, apiKey, seed };
}

type Message = { role: string; content: string };
const user = (content: string): Message => ({ role: "user", content });
const reply = (content: string): Message => ({ role: "assistant", content });

async function call(
  setup: { apiKey: { key: string }; slug: string },
  messages: Message[],
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const response = await app.fetch(
    new Request("http://localhost/api/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${setup.apiKey.key}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ model: setup.slug, messages, ...extra }),
    }),
  );
  if (extra.stream) await response.text();
  else await response.json();
  return response;
}

function requestsOf(workspace: string) {
  return db
    .select()
    .from(telemetryRequests)
    .where(eq(telemetryRequests.workspaceId, workspace))
    .orderBy(telemetryRequests.startedAt, telemetryRequests.id);
}

async function countOf(table: typeof telemetryNodes | typeof telemetryBlobs, workspace: string) {
  const [row] = await db
    .select({ value: count() })
    .from(table)
    .where(eq(table.workspaceId, workspace));
  return row!.value;
}

/** Opens a sealed blob with the owner seed under the documented AAD. */
async function openBlob(workspace: string, seed: Uint8Array, blobId: string) {
  const [blob] = await db.select().from(telemetryBlobs).where(eq(telemetryBlobs.id, blobId));
  if (!blob?.sealedCapsule || !blob.sealedEnvelope || !blob.sealedRequestId) {
    throw new Error("Blob is not sealed");
  }
  const requestId = blob.sealedRequestId;
  const capsuleKey = await openCapsule({
    seed,
    capsule: decodeCapsule(new Uint8Array(blob.sealedCapsule)),
    aad: {
      table: "telemetry_capsules",
      workspace,
      parent: requestId,
      record: requestId,
      field: "capsule",
    },
  });
  const plaintext = await openWithCapsule({
    capsuleKey,
    envelope: new Uint8Array(blob.sealedEnvelope),
    aad: {
      table: "telemetry_blobs",
      workspace,
      parent: requestId,
      record: blob.hash,
      field: "content",
    },
    pad: "content",
  });
  const payload = JSON.parse(new TextDecoder().decode(plaintext)) as {
    content: string;
    meta?: unknown;
  };
  return { content: JSON.parse(payload.content) as unknown, meta: payload.meta };
}

async function nodeOf(id: string | null) {
  if (!id) return undefined;
  const [node] = await db.select().from(telemetryNodes).where(eq(telemetryNodes.id, id));
  return node;
}

/** Removes queued export jobs of `requests`, so other suites' drains never claim them. */
async function dropJobs(requests: string[]) {
  await db
    .delete(jobs)
    .where(
      and(
        eq(jobs.type, DELIVER_TELEMETRY_JOB),
        inArray(sql`${jobs.payload}->>'request'`, requests),
      ),
    );
}

describe("capture", () => {
  test("a JSON completion stores one request with sealed content the owner can open", async () => {
    const setup = await gateway();
    const response = await call(setup, [{ role: "system", content: "Be brief." }, user("hi")], {
      temperature: 0.2,
      trace: { trace_id: "run-1", team: "search" },
    });
    expect(response.status).toBe(200);

    const [request, ...rest] = await requestsOf(setup.workspace);
    expect(rest).toHaveLength(0);
    expect(request).toMatchObject({
      source: "gateway",
      apiKeyId: setup.apiKey.id,
      userId: setup.owner.id,
      model: setup.slug,
      provider: "p",
      stream: false,
      status: "ok",
      finishReason: "stop",
      inputTokens: 10,
      outputTokens: 5,
      recordsInputs: true,
      recordsOutputs: true,
      lineageKind: "root",
    });
    expect(request!.requestId).toStartWith("gen-");
    expect(request!.attempts).toHaveLength(1);
    expect(request!.attempts[0]).toMatchObject({ provider: "p", outcome: "ok" });
    expect(request!.sealedErrorEnvelope).toBeNull();

    const input = await nodeOf(request!.inputNodeId);
    const output = await nodeOf(request!.outputNodeId);
    expect(input).toMatchObject({ depth: 1, origin: "input", parentId: null });
    expect(output).toMatchObject({ depth: 2, origin: "output", parentId: input!.id });

    const seed = setup.seed!;
    expect(await openBlob(setup.workspace, seed, input!.blobId)).toEqual({
      content: user("hi"),
      meta: { role: "user" },
    });
    expect((await openBlob(setup.workspace, seed, output!.blobId)).content).toEqual(reply("Hi!"));
    expect((await openBlob(setup.workspace, seed, request!.systemBlobId!)).content).toEqual([
      { role: "system", content: "Be brief." },
    ]);
    // Parameters keep fields the request schema does not know.
    expect((await openBlob(setup.workspace, seed, request!.paramsBlobId!)).content).toMatchObject({
      temperature: 0.2,
      trace: { trace_id: "run-1", team: "search" },
    });
  });

  test("an SSE completion stores its streamed output, usage and timing", async () => {
    const setup = await gateway();
    const response = await call(setup, [user("stream please")], { stream: true });
    expect(response.status).toBe(200);

    const [request, ...rest] = await requestsOf(setup.workspace);
    expect(rest).toHaveLength(0);
    expect(request).toMatchObject({ stream: true, status: "ok", inputTokens: 10, outputTokens: 5 });
    expect(request!.ttftMs).not.toBeNull();
    const output = await nodeOf(request!.outputNodeId);
    expect((await openBlob(setup.workspace, setup.seed!, output!.blobId)).content).toEqual(
      reply("Hi!"),
    );
  });

  test("shared prefixes are stored once and lineage classifies continue, retry, branch and compacted", async () => {
    const setup = await gateway();
    const session = { "x-session-id": "ses_lineage" };
    await call(setup, [user("u1")], {}, session);
    await call(setup, [user("u1"), reply("Hi!"), user("u2")], {}, session);
    await call(setup, [user("u1"), reply("Hi!"), user("u2")], {}, session);
    await call(setup, [user("u1"), reply("Hi!"), user("u3")], {}, session);
    await call(setup, [user("summary")], { temperature: 0.5 }, session);

    const [root, next, retry, branch, compacted] = await requestsOf(setup.workspace);
    expect(root).toMatchObject({ lineageKind: "root", changes: null });
    expect(next).toMatchObject({
      lineageKind: "continue",
      lineageRequestId: root!.id,
      lineageDepth: 2,
      changes: null,
    });
    expect(retry).toMatchObject({
      lineageKind: "retry",
      lineageRequestId: next!.id,
      lineageDepth: 3,
    });
    // `u3` diverges below the reply that `u2` already continued.
    expect(branch).toMatchObject({
      lineageKind: "branch",
      lineageRequestId: root!.id,
      lineageDepth: 2,
    });
    expect(compacted).toMatchObject({ lineageKind: "compacted" });
    expect(compacted!.changes).toMatchObject({
      previous: branch!.id,
      params: { from: branch!.paramsBlobId!, to: compacted!.paramsBlobId! },
    });

    // u1, Hi!, u2, Hi! (below u2), u3, Hi! (below u3), summary, Hi! (below summary).
    expect(await countOf(telemetryNodes, setup.workspace)).toBe(8);
    // Messages u1, u2, u3, summary, Hi!, two params blobs and the allowlisted headers.
    expect(await countOf(telemetryBlobs, setup.workspace)).toBe(8);
    expect(next!.inputNodeId).toBe(retry!.inputNodeId);
    expect(new Set([root, next, retry, branch, compacted].map((row) => row!.sessionId)).size).toBe(
      1,
    );
    const [stored] = await db
      .select()
      .from(telemetrySessions)
      .where(eq(telemetrySessions.id, root!.sessionId!));
    expect(stored!.key).toBe("header:ses_lineage");
  });

  test("message-hash sessions keep the first-turn key across turns", async () => {
    const setup = await gateway();
    await call(setup, [user("hello there")]);
    await call(setup, [user("hello there"), reply("Hi!"), user("again")]);
    const [first, second] = await requestsOf(setup.workspace);
    expect(first!.sessionId).not.toBeNull();
    expect(second!.sessionId).toBe(first!.sessionId);
    expect(second!.lineageKind).toBe("continue");
  });

  test("a key with telemetry off and a workspace with capture off are not captured", async () => {
    const setup = await gateway();
    await setup.owner.caller.gateway.keys.setTelemetry({
      workspace: setup.workspace,
      key: setup.apiKey.id,
      telemetry: "off",
    });
    expect((await call(setup, [user("hi")])).status).toBe(200);
    expect(await requestsOf(setup.workspace)).toHaveLength(0);

    const off = await gateway({ capture: false });
    expect((await call(off, [user("hi")])).status).toBe(200);
    expect(await requestsOf(off.workspace)).toHaveLength(0);
    expect(await countOf(telemetryBlobs, off.workspace)).toBe(0);
  });

  test("without an owner key content is never stored, only fingerprints", async () => {
    const setup = await gateway({ keys: false });
    await call(setup, [user("secret")]);
    const [request] = await requestsOf(setup.workspace);
    expect(request!.recordsInputs).toBe(true);
    const blobs = await db
      .select()
      .from(telemetryBlobs)
      .where(eq(telemetryBlobs.workspaceId, setup.workspace));
    expect(blobs.length).toBeGreaterThan(0);
    for (const blob of blobs) {
      expect(blob.sealedEnvelope).toBeNull();
      expect(blob.sealedEpoch).toBeNull();
    }
  });

  test("a later recording request upgrades a fingerprint-only blob in place", async () => {
    const setup = await gateway({ record: false });
    await call(setup, [user("same message")]);
    const [before] = await requestsOf(setup.workspace);
    const input = await nodeOf(before!.inputNodeId);
    const [unrecorded] = await db
      .select()
      .from(telemetryBlobs)
      .where(eq(telemetryBlobs.id, input!.blobId));
    expect(unrecorded!.sealedEnvelope).toBeNull();

    await setup.owner.caller.telemetry.setSettings({
      workspace: setup.workspace,
      enabled: true,
      recordInputs: true,
      recordOutputs: true,
    });
    await call(setup, [user("same message")]);
    const [, after] = await requestsOf(setup.workspace);
    expect(after!.inputNodeId).toBe(before!.inputNodeId);
    expect(after!.lineageKind).toBe("retry");
    expect((await openBlob(setup.workspace, setup.seed!, input!.blobId)).content).toEqual(
      user("same message"),
    );
  });

  test("concurrent identical captures all succeed and share their rows", async () => {
    const setup = await gateway();
    const messages = [user("race"), reply("Hi!"), user("race again")];
    const responses = await Promise.all([1, 2, 3, 4].map(() => call(setup, messages)));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);

    const rows = await requestsOf(setup.workspace);
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.inputNodeId)).size).toBe(1);
    expect(new Set(rows.map((row) => row.sessionId)).size).toBe(1);
    expect(await countOf(telemetryNodes, setup.workspace)).toBe(4);
  });

  test("a routing failure is captured with its attempts and a sealed error", async () => {
    const setup = await gateway({ behaviour: { kind: "error", status: 500 } });
    const response = await call(setup, [user("fail")]);
    expect(response.status).toBeGreaterThanOrEqual(400);

    const [request] = await requestsOf(setup.workspace);
    expect(request!.status).toBe("error");
    expect(request!.outputNodeId).toBeNull();
    expect(request!.attempts.length).toBeGreaterThan(0);
    expect(request!.attempts[0]).toMatchObject({ provider: "p", outcome: "error", status: 500 });
    // The upstream text is only in the sealed error, never in the stored attempts.
    expect(JSON.stringify(request!.attempts)).not.toContain("secret detail");
    expect(request!.sealedErrorEnvelope).not.toBeNull();
  });
});

describe("chatroom capture", () => {
  /** Title generation trails the turn; its sealed title is the completion signal. */
  async function awaitTitle(chatId: string) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const [row] = await db.select().from(chats).where(eq(chats.id, chatId));
      if (row?.sealedTitle) return;
      // Polling for the sealed title itself (the completion signal), not a fixed delay.
      // oxlint-disable-next-line code-quality/no-real-timers-in-tests
      await Bun.sleep(10);
    }
    throw new Error("Title generation did not complete.");
  }

  function send(
    member: ChatTestUser,
    chat: Awaited<ReturnType<typeof createKeyedChat>>,
    slug: string,
  ) {
    const body = JSON.stringify({
      id: chat.id,
      model: slug,
      messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Say hello" }] }],
      recipientKey: {
        e2eeId: chat.keys.e2eeId,
        epoch: chat.keys.epoch,
        publicKey: toBase64Url(chat.keys.publicKeys.get(chat.keys.epoch)!),
      },
    });
    const headers = new Headers(member.headers);
    headers.set("content-type", "application/json");
    headers.set("content-length", String(new TextEncoder().encode(body).byteLength));
    return app.fetch(new Request("http://localhost/api/chat", { method: "POST", headers, body }));
  }

  test("a chat turn is captured without content even when the workspace records content", async () => {
    const setup = await keyedTeam();
    const slug = await routeTo(setup.owner.caller, setup.workspace, { kind: "ok" });
    await setup.owner.caller.gateway.models.setTitleModel({
      workspace: setup.workspace,
      model: slug,
    });
    await setup.owner.caller.telemetry.setSettings({
      workspace: setup.workspace,
      enabled: true,
      recordInputs: true,
      recordOutputs: true,
    });
    const chat = await createKeyedChat(setup, setup.member, "workspace");

    const response = await send(setup.member, chat, slug);
    expect(response.status).toBe(200);
    await response.text();
    await awaitTitle(chat.id);

    // The turn and its title generation are both captured, fingerprints only.
    const rows = await requestsOf(setup.workspace);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        source: "chatroom",
        chatId: chat.id,
        userId: setup.member.id,
        apiKeyId: null,
        status: "ok",
        recordsInputs: false,
        recordsOutputs: false,
        sealedErrorEnvelope: null,
      });
      expect(row.inputNodeId).not.toBeNull();
      expect(row.outputNodeId).not.toBeNull();
    }
    const [sealed] = await db
      .select({ value: count() })
      .from(telemetryBlobs)
      .where(
        and(
          eq(telemetryBlobs.workspaceId, setup.workspace),
          sql`${telemetryBlobs.sealedEnvelope} is not null`,
        ),
      );
    expect(sealed!.value).toBe(0);
  });

  test("with the Chatroom recording switch on, a chat turn stores owner-openable sealed content", async () => {
    const setup = await keyedTeam();
    const slug = await routeTo(setup.owner.caller, setup.workspace, { kind: "ok" });
    await setup.owner.caller.gateway.models.setTitleModel({
      workspace: setup.workspace,
      model: slug,
    });
    await setup.owner.caller.telemetry.setSettings({
      workspace: setup.workspace,
      enabled: true,
      recordInputs: true,
      recordOutputs: true,
      recordChatroomContent: true,
    });
    const chat = await createKeyedChat(setup, setup.member, "workspace");

    const response = await send(setup.member, chat, slug);
    expect(response.status).toBe(200);
    await response.text();
    await awaitTitle(chat.id);

    // The turn and its title generation are both captured with sealed content.
    const rows = await requestsOf(setup.workspace);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        source: "chatroom",
        chatId: chat.id,
        userId: setup.member.id,
        status: "ok",
        recordsInputs: true,
        recordsOutputs: true,
      });
    }

    const seed = setup.workspaceKeys.ownerSeeds.get(1)!;
    const outputs = await Promise.all(
      rows.map(async (row) => ({
        row,
        output: JSON.stringify(
          (await openBlob(setup.workspace, seed, (await nodeOf(row.outputNodeId))!.blobId)).content,
        ),
      })),
    );
    const turn = outputs.find((entry) => entry.output.includes("Hi!"))!;
    const title = outputs.find((entry) => entry.row.id !== turn.row.id)!;
    expect(
      JSON.stringify(
        (await openBlob(setup.workspace, seed, (await nodeOf(turn.row.inputNodeId))!.blobId))
          .content,
      ),
    ).toContain("Say hello");
    expect(turn.output).toContain("Hi!");
    // The title request captured the first prompt under the same flags.
    expect(
      JSON.stringify(
        (await openBlob(setup.workspace, seed, (await nodeOf(title.row.inputNodeId))!.blobId))
          .content,
      ),
    ).toContain("Say hello");
  });
});

describe("export", () => {
  function spansOf(payload: OtlpPayload) {
    return payload.resourceSpans[0]!.scopeSpans[0]!.spans;
  }
  function attributeKeys(payload: OtlpPayload) {
    return spansOf(payload)[0]!.attributes.map((attribute) => attribute.key);
  }

  test("the delivery job sends metadata only to privacy-mode destinations, with stored headers", async () => {
    const setup = await gateway();
    const path = `/meta-${crypto.randomUUID()}`;
    await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "otlp",
      name: "Collector",
      endpoint: `http://127.0.0.1:${receiver.port}${path}`,
      headers: { "X-Api-Key": "collector-secret" },
    });
    await call(setup, [user("export me")]);
    const [request] = await requestsOf(setup.workspace);

    const queued = await db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.type, DELIVER_TELEMETRY_JOB),
          sql`${jobs.payload}->>'request' = ${request!.id}`,
        ),
      );
    expect(queued).toHaveLength(1);
    await dropJobs([request!.id]);

    const services = await getTestServices();
    await deliverMetadata({ db, kv: services.ports.kv, secrets: services.secrets }, request!.id);
    const deliveries = received.get(`${path}/v1/traces`) ?? [];
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.headers.get("x-api-key")).toBe("collector-secret");
    const keys = attributeKeys(deliveries[0]!.body);
    expect(keys).toContain("radium.request.id");
    expect(keys).not.toContain("gen_ai.input.messages");
    expect(keys).not.toContain("gen_ai.output.messages");

    const [destination] = await setup.owner.caller.telemetry.destinations.list({
      workspace: setup.workspace,
    });
    expect(destination!.lastDeliveryAt).not.toBeNull();
    expect(destination!.lastError).toBeNull();
  });

  test("a content destination receives the recorded content from the capturing request", async () => {
    const setup = await gateway();
    const path = `/content-${crypto.randomUUID()}`;
    await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "webhook",
      name: "Content",
      endpoint: `http://127.0.0.1:${receiver.port}${path}`,
      privacyMode: false,
    });
    await call(setup, [user("content please")]);

    const deliveries = received.get(path) ?? [];
    expect(deliveries).toHaveLength(1);
    const attributes = Object.fromEntries(
      spansOf(deliveries[0]!.body)[0]!.attributes.map((item) => [item.key, item.value]),
    );
    expect(JSON.parse(attributes["gen_ai.input.messages"]!.stringValue as string)).toEqual([
      { role: "user", parts: [{ type: "text", content: "content please" }] },
    ]);
    expect(attributes["gen_ai.output.messages"]).toBeDefined();
    // Content destinations are served in-request only: no job is queued for them.
    const [request] = await requestsOf(setup.workspace);
    const queued = await db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.type, DELIVER_TELEMETRY_JOB),
          sql`${jobs.payload}->>'request' = ${request!.id}`,
        ),
      );
    expect(queued).toHaveLength(0);
  });

  test("a content destination gets no content for requests that did not record it", async () => {
    const setup = await gateway({ record: false });
    const path = `/norecord-${crypto.randomUUID()}`;
    await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "webhook",
      name: "Content",
      endpoint: `http://127.0.0.1:${receiver.port}${path}`,
      privacyMode: false,
    });
    await call(setup, [user("private")]);
    const deliveries = received.get(path) ?? [];
    expect(deliveries).toHaveLength(1);
    expect(attributeKeys(deliveries[0]!.body)).not.toContain("gen_ai.input.messages");
    expect(JSON.stringify(deliveries[0]!.body)).not.toContain("private");
  });

  test("sampling 0, disabled destinations and excluded keys send nothing", async () => {
    const setup = await gateway();
    const base = `http://127.0.0.1:${receiver.port}`;
    const paths = [1, 2, 3].map(() => `/skip-${crypto.randomUUID()}`);
    await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "webhook",
      name: "Sampled out",
      endpoint: `${base}${paths[0]}`,
      privacyMode: false,
      samplingRate: 0,
    });
    await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "webhook",
      name: "Disabled",
      endpoint: `${base}${paths[1]}`,
      privacyMode: false,
      enabled: false,
    });
    await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "webhook",
      name: "Excluded",
      endpoint: `${base}${paths[2]}`,
      privacyMode: false,
      excludeApiKeys: [setup.apiKey.id],
    });
    await call(setup, [user("nobody gets this")]);
    for (const path of paths) expect(received.get(path)).toBeUndefined();
  });

  test("a failing destination records its error without failing the request", async () => {
    const setup = await gateway();
    const { id } = await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "webhook",
      name: "Broken",
      endpoint: `http://127.0.0.1:${receiver.port}/x-${crypto.randomUUID()}/fail`,
      privacyMode: false,
    });
    expect((await call(setup, [user("still fine")])).status).toBe(200);
    const [destination] = await setup.owner.caller.telemetry.destinations.list({
      workspace: setup.workspace,
    });
    expect(destination).toMatchObject({ id, lastError: "HTTP 500" });
  });
});

describe("telemetry.destinations", () => {
  test("owners manage destinations; header values are write-only", async () => {
    const setup = await gateway();
    const { owner, workspace } = setup;
    const { id } = await owner.caller.telemetry.destinations.create({
      workspace,
      kind: "otlp",
      name: "  Langfuse  ",
      endpoint: "https://otel.example.com",
      headers: { Authorization: "Bearer top-secret" },
      includeApiKeys: [setup.apiKey.id, setup.apiKey.id],
    });
    const [listed] = await owner.caller.telemetry.destinations.list({ workspace });
    expect(listed).toMatchObject({
      id,
      kind: "otlp",
      name: "Langfuse",
      enabled: true,
      privacyMode: true,
      samplingRate: 1,
      includeApiKeys: [setup.apiKey.id],
      excludeApiKeys: [],
      hasHeaders: true,
      lastDeliveryAt: null,
    });
    expect(JSON.stringify(listed)).not.toContain("top-secret");

    // Omitted headers are kept; `{}` removes them.
    await owner.caller.telemetry.destinations.update({
      workspace,
      destination: id,
      samplingRate: 0.5,
    });
    expect((await owner.caller.telemetry.destinations.list({ workspace }))[0]).toMatchObject({
      samplingRate: 0.5,
      hasHeaders: true,
    });
    await owner.caller.telemetry.destinations.update({ workspace, destination: id, headers: {} });
    expect((await owner.caller.telemetry.destinations.list({ workspace }))[0]!.hasHeaders).toBe(
      false,
    );

    await owner.caller.telemetry.destinations.delete({ workspace, destination: id });
    expect(await owner.caller.telemetry.destinations.list({ workspace })).toEqual([]);
  });

  test("members, strangers and anonymous callers are refused", async () => {
    const setup = await gateway();
    const { workspace } = setup;
    const { id } = await setup.owner.caller.telemetry.destinations.create({
      workspace,
      kind: "webhook",
      name: "Hook",
      endpoint: "https://hooks.example.com/in",
    });
    const anonymous = appRouter.createCaller(await createTestContext());
    for (const [caller, code] of [
      [setup.member.caller, "FORBIDDEN"],
      [setup.stranger.caller, "NOT_FOUND"],
      [anonymous, "UNAUTHORIZED"],
    ] as const) {
      await expect(caller.telemetry.destinations.list({ workspace })).rejects.toMatchObject({
        code,
      });
      await expect(
        caller.telemetry.destinations.create({
          workspace,
          kind: "webhook",
          name: "Mine",
          endpoint: "https://hooks.example.com/x",
        }),
      ).rejects.toMatchObject({ code });
      await expect(
        caller.telemetry.destinations.update({ workspace, destination: id, enabled: false }),
      ).rejects.toMatchObject({ code });
      await expect(
        caller.telemetry.destinations.delete({ workspace, destination: id }),
      ).rejects.toMatchObject({ code });
      await expect(
        caller.telemetry.destinations.test({ workspace, destination: id }),
      ).rejects.toMatchObject({ code });
    }
    expect(await setup.owner.caller.telemetry.destinations.list({ workspace })).toHaveLength(1);

    // Another owner cannot reach it through their own workspace.
    const other = await gateway();
    await expect(
      other.owner.caller.telemetry.destinations.delete({
        workspace: other.workspace,
        destination: id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("insecure endpoints, credentials in URLs, bad sampling, bad headers and foreign keys are rejected", async () => {
    const setup = await gateway();
    const other = await gateway();
    const create = (input: Record<string, unknown>) =>
      setup.owner.caller.telemetry.destinations.create({
        workspace: setup.workspace,
        kind: "webhook",
        name: "Hook",
        endpoint: "https://hooks.example.com/in",
        ...input,
      } as Parameters<typeof setup.owner.caller.telemetry.destinations.create>[0]);
    for (const input of [
      { endpoint: "http://hooks.example.com/in" },
      { endpoint: "https://user:pass@hooks.example.com/in" },
      { samplingRate: 1.5 },
      { name: "x".repeat(81) },
      { name: "   " },
      { headers: { "Bad Header": "v" } },
      { headers: { "X-Ok": "line\r\nInjected: 1" } },
      { includeApiKeys: [other.apiKey.id] },
    ]) {
      await expect(create(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(
      await setup.owner.caller.telemetry.destinations.list({ workspace: setup.workspace }),
    ).toEqual([]);
  });

  test("test sends a synthetic span with the stored headers and records the outcome", async () => {
    const setup = await gateway();
    const path = `/test-${crypto.randomUUID()}`;
    const { id } = await setup.owner.caller.telemetry.destinations.create({
      workspace: setup.workspace,
      kind: "otlp",
      name: "Collector",
      endpoint: `http://localhost:${receiver.port}${path}`,
      headers: { "X-Token": "t" },
    });
    expect(
      await setup.owner.caller.telemetry.destinations.test({
        workspace: setup.workspace,
        destination: id,
      }),
    ).toEqual({ ok: true });
    const deliveries = received.get(`${path}/v1/traces`) ?? [];
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.headers.get("x-token")).toBe("t");
  });
});
