import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { DEFAULT_PROVIDER_ROUTING, DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";
import { eq } from "drizzle-orm";
import type { Server } from "bun";

import { chatCompletions } from "gateway/db/schema/gateway";
import { createApp } from "../http/app";
import type { Database } from "platform/ports/types";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { appRouter } from "../trpc/router";
import type {
  ChatCompletions_NotStreaming_ResponseBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "gateway/openai/types";

type Caller = ReturnType<typeof appRouter.createCaller>;

/**
 * A local OpenAI-compatible upstream (`/v1/chat/completions`). Each API key names its behaviour,
 * so one server serves every test; `hits` counts requests per key.
 */
type Behaviour =
  | { kind: "ok"; text?: string }
  | { kind: "error"; status: number; body: string; headers?: Record<string, string> };
const behaviours = new Map<string, Behaviour>();
const hits = new Map<string, number>();
let upstream: Server<undefined>;

function completionJson(text: string) {
  return {
    id: "upstream-1",
    object: "chat.completion",
    created: 1,
    model: "upstream-model",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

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

let app: ReturnType<typeof createApp>;
let db: Database;
let anonymous: Caller;

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      hits.set(key, (hits.get(key) ?? 0) + 1);
      const body = (await request.json()) as { stream?: boolean };
      const behaviour = behaviours.get(key) ?? { kind: "error", status: 401, body: "{}" };
      if (behaviour.kind === "error") {
        return new Response(behaviour.body, {
          status: behaviour.status,
          headers: { "content-type": "application/json", ...behaviour.headers },
        });
      }
      const text = behaviour.text ?? "Hello there";
      if (body.stream) {
        return new Response(completionStream(text), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json(completionJson(text));
    },
  });
  db = (await getTestServices()).ports.db;
  app = createApp(getTestServices);
  anonymous = appRouter.createCaller(await createTestContext());
});

afterAll(() => {
  upstream.stop(true);
});

async function signedIn() {
  const created = await createTestUser();
  return {
    id: created.id,
    email: created.email,
    caller: appRouter.createCaller(await createTestContext(created.headers)),
  };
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

/**
 * A workspace with provider `p` (on the fake upstream) offering a fresh model, one Gateway key,
 * and a credential per behaviour (in creation order).
 */
async function gateway(credentials: Behaviour[]) {
  const [owner, member, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  const slug = `m-${crypto.randomUUID()}`;
  await owner.caller.gateway.providers.import({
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
  const keys: string[] = [];
  const ids: string[] = [];
  for (const behaviour of credentials) {
    const key = `sk-${crypto.randomUUID()}`;
    behaviours.set(key, behaviour);
    keys.push(key);
    const { id } = await owner.caller.gateway.credentials.create({
      workspace,
      provider: "p",
      values: { API_KEY: key },
    });
    ids.push(id);
  }
  const apiKey = await owner.caller.gateway.keys.create({ workspace, name: "test" });
  return { owner, member, stranger, workspace, slug, keys, credentialIds: ids, apiKey };
}

function call(apiKey: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return app.fetch(
    new Request("http://localhost/api/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

function listModels(apiKey: string) {
  return app.fetch(
    new Request("http://localhost/api/openai/v1/models", {
      headers: { authorization: `Bearer ${apiKey}` },
    }),
  );
}

async function completionsOf(apiKeyId: string) {
  return await db.select().from(chatCompletions).where(eq(chatCompletions.apiKeyId, apiKeyId));
}

const hello = { messages: [{ role: "user", content: "hi" }] };

describe("chat completions", () => {
  test("JSON completion returns OpenAI shape and records one usage row", async () => {
    const setup = await gateway([{ kind: "ok", text: "Hi!" }]);
    const response = await call(
      setup.apiKey.key,
      { ...hello, model: setup.slug },
      { "x-session-id": "ses_1" },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletions_NotStreaming_ResponseBody_Type;
    expect(body.id).toStartWith("gen-");
    expect(body.provider).toBe("p");
    expect(body.choices[0]?.message.content).toBe("Hi!");

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workspaceId: setup.workspace,
      provider: "p",
      credentialId: setup.credentialIds[0],
      clientSession: "ses_1",
      streamed: false,
      canceled: false,
      genId: body.id,
      promptTokens: 10,
      completionTokens: 5,
      quoteSource: "catalog",
    });
    // 10 × 0.000001 + 5 × 0.000002
    expect(rows[0]!.estimatedCost).toBeCloseTo(0.00002, 12);
    expect(rows[0]!.cost).toBeCloseTo(0.00002, 12);
  });

  test("SSE completion streams chunks and [DONE], then records usage", async () => {
    const setup = await gateway([{ kind: "ok", text: "Streamed" }]);
    const response = await call(setup.apiKey.key, { ...hello, model: setup.slug, stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    const text = await response.text();
    const events = text
      .split("\n\n")
      .filter(Boolean)
      .map((event) => event.replace(/^data: /, ""));
    expect(events.at(-1)).toBe("[DONE]");
    const chunks = events
      .slice(0, -1)
      .map((event) => JSON.parse(event) as ChatCompletions_Streaming_Chunk_Type);
    expect(chunks.every((chunk) => chunk.id.startsWith("gen-") && chunk.provider === "p")).toBe(
      true,
    );
    expect(chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? "").join("")).toBe("Streamed");

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      streamed: true,
      promptTokens: 10,
      completionTokens: 5,
      genId: chunks[0]!.id,
    });
  });

  test("missing, invalid and revoked keys answer 401; revocation applies to the next call", async () => {
    const setup = await gateway([{ kind: "ok" }]);
    const unauthenticated = await app.fetch(new Request("http://localhost/api/openai/v1/models"));
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toEqual({
      error: { message: "The Authorization field is empty!", code: 401 },
    });
    expect((await listModels(`${setup.apiKey.key}x`)).status).toBe(401);

    expect((await call(setup.apiKey.key, { ...hello, model: setup.slug })).status).toBe(200);
    await setup.owner.caller.gateway.keys.revoke({
      workspace: setup.workspace,
      key: setup.apiKey.id,
    });
    const revoked = await call(setup.apiKey.key, { ...hello, model: setup.slug });
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({
      error: { message: "The Authorization is invalid!", code: 401 },
    });
  });

  test("validation errors are authenticated and shaped {error:{message,code}}", async () => {
    const setup = await gateway([{ kind: "ok" }]);
    // Unauthenticated callers get 401, not schema details.
    const unauthenticated = await app.fetch(
      new Request("http://localhost/api/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: setup.slug }),
      }),
    );
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toEqual({
      error: { message: "The Authorization field is empty!", code: 401 },
    });

    // Authenticated callers get a bounded human-readable message in the standard error shape.
    const invalid = await call(setup.apiKey.key, { model: setup.slug });
    expect(invalid.status).toBe(400);
    const body = (await invalid.json()) as { error: { message: unknown; code: unknown } };
    expect(body.error.code).toBe(400);
    expect(typeof body.error.message).toBe("string");
    expect(body.error.message as string).toContain("Invalid request body");
    expect(body.error.message as string).toContain("messages");
  });

  test("disabled and tombstoned providers are not routable and leave /models", async () => {
    const setup = await gateway([{ kind: "ok" }]);
    const listed: unknown = await (await listModels(setup.apiKey.key)).json();
    expect(listed).toMatchObject({
      object: "list",
      data: [
        {
          id: setup.slug,
          object: "model",
          pricing: { prompt: "0.000001", completion: "0.000002" },
          context_length: 128_000,
          supported_parameters: ["tools"],
        },
      ],
    });

    await setup.owner.caller.gateway.providers.setEnabled({
      workspace: setup.workspace,
      slug: "p",
      enabled: false,
    });
    const disabled = await call(setup.apiKey.key, { ...hello, model: setup.slug });
    expect(disabled.status).toBe(400);
    expect(await disabled.json()).toMatchObject({
      error: { message: `Model ${setup.slug} has no configured providers.` },
    });
    expect(await (await listModels(setup.apiKey.key)).json()).toEqual({ object: "list", data: [] });

    await setup.owner.caller.gateway.providers.setEnabled({
      workspace: setup.workspace,
      slug: "p",
      enabled: true,
    });
    expect((await call(setup.apiKey.key, { ...hello, model: setup.slug })).status).toBe(200);
    await setup.owner.caller.gateway.providers.remove({ workspace: setup.workspace, slug: "p" });
    expect((await call(setup.apiKey.key, { ...hello, model: setup.slug })).status).toBe(400);
    expect(await (await listModels(setup.apiKey.key)).json()).toEqual({ object: "list", data: [] });

    const unknown = await call(setup.apiKey.key, {
      ...hello,
      model: `missing-${crypto.randomUUID()}`,
    });
    expect(unknown.status).toBe(404);
  });
});

describe("routing", () => {
  test("a 429 fails over to the next credential and cools the first one down", async () => {
    const setup = await gateway([
      { kind: "error", status: 429, body: JSON.stringify({ error: { message: "slow down" } }) },
      { kind: "ok" },
    ]);
    // Fill-first with the failing credential ranked first makes the order deterministic.
    await setup.owner.caller.gateway.routing.setSettings({
      workspace: setup.workspace,
      settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first" },
    });
    await setup.owner.caller.gateway.routing.setProviderRouting({
      workspace: setup.workspace,
      provider: "p",
      routing: DEFAULT_PROVIDER_ROUTING,
      credentials: [{ credential: setup.credentialIds[0]!, priority: 1, weight: 1 }],
    });

    const response = await call(setup.apiKey.key, { ...hello, model: setup.slug });
    expect(response.status).toBe(200);
    expect(hits.get(setup.keys[0]!)).toBe(1);
    expect(hits.get(setup.keys[1]!)).toBe(1);
    expect((await completionsOf(setup.apiKey.id))[0]!.credentialId).toBe(setup.credentialIds[1]!);

    const { cooldowns } = await setup.owner.caller.gateway.routing.configuration({
      workspace: setup.workspace,
    });
    expect(cooldowns).toMatchObject([
      {
        provider: "p",
        credential: setup.credentialIds[0],
        model: setup.slug,
        reason: "quota",
        status: 429,
        backoffLevel: 1,
        message: "slow down",
      },
    ]);
    expect(cooldowns[0]!.nextRetryAt).toBeGreaterThan(Date.now());

    // The cooling credential is skipped on the next call.
    expect((await call(setup.apiKey.key, { ...hello, model: setup.slug })).status).toBe(200);
    expect(hits.get(setup.keys[0]!)).toBe(1);

    await setup.owner.caller.gateway.routing.resetCooldown({
      workspace: setup.workspace,
      provider: "p",
    });
    expect(
      (await setup.owner.caller.gateway.routing.configuration({ workspace: setup.workspace }))
        .cooldowns,
    ).toEqual([]);
  });

  test("a 5xx on every credential returns the upstream status after the retry rounds", async () => {
    const setup = await gateway([
      {
        kind: "error",
        status: 503,
        body: JSON.stringify({ error: { message: "down", code: "overloaded" } }),
      },
    ]);
    await setup.owner.caller.gateway.routing.setSettings({
      workspace: setup.workspace,
      settings: { ...DEFAULT_ROUTING_SETTINGS, requestRetry: 0 },
    });
    const response = await call(setup.apiKey.key, { ...hello, model: setup.slug });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { message: "down", code: "overloaded", status: 503, provider: "p" },
    });
    expect(await completionsOf(setup.apiKey.id)).toEqual([]);
  });

  test("session affinity keeps a conversation on one credential", async () => {
    const setup = await gateway([{ kind: "ok" }, { kind: "ok" }]);
    await setup.owner.caller.gateway.routing.setSettings({
      workspace: setup.workspace,
      settings: { ...DEFAULT_ROUTING_SETTINGS, sessionAffinity: true },
    });
    for (let index = 0; index < 4; index++) {
      const response = await call(
        setup.apiKey.key,
        { ...hello, model: setup.slug },
        { "x-session-id": "conversation" },
      );
      expect(response.status).toBe(200);
    }
    const counts = setup.keys.map((key) => hits.get(key) ?? 0).sort();
    expect(counts).toEqual([0, 4]);

    // Without a session, round-robin alternates credentials.
    await setup.owner.caller.gateway.routing.setSettings({
      workspace: setup.workspace,
      settings: DEFAULT_ROUTING_SETTINGS,
    });
    for (let index = 0; index < 2; index++) {
      await call(setup.apiKey.key, { ...hello, model: setup.slug, user: undefined });
    }
    expect(setup.keys.map((key) => hits.get(key) ?? 0).sort()).toEqual([1, 5]);
  });

  test("error rules stop or continue failover", async () => {
    const setup = await gateway([
      {
        kind: "error",
        status: 500,
        body: JSON.stringify({ error: { message: "fatal: broken prompt" } }),
      },
      { kind: "ok" },
    ]);
    await setup.owner.caller.gateway.routing.setSettings({
      workspace: setup.workspace,
      settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first", disableCooling: true },
    });
    const rank = [{ credential: setup.credentialIds[0]!, priority: 1, weight: 1 }];
    await setup.owner.caller.gateway.routing.setProviderRouting({
      workspace: setup.workspace,
      provider: "p",
      routing: {
        ...DEFAULT_PROVIDER_ROUTING,
        errorRules: [{ status: 500, match: ["fatal"], matchRegex: [], action: "stop" }],
      },
      credentials: rank,
    });
    expect((await call(setup.apiKey.key, { ...hello, model: setup.slug })).status).toBe(500);
    expect(hits.get(setup.keys[1]!)).toBeUndefined();

    // 400 normally stops; a `continue` rule fails over instead.
    behaviours.set(setup.keys[0]!, {
      kind: "error",
      status: 400,
      body: JSON.stringify({ error: { message: "try elsewhere" } }),
    });
    expect((await call(setup.apiKey.key, { ...hello, model: setup.slug })).status).toBe(400);
    expect(hits.get(setup.keys[1]!)).toBeUndefined();
    await setup.owner.caller.gateway.routing.setProviderRouting({
      workspace: setup.workspace,
      provider: "p",
      routing: {
        ...DEFAULT_PROVIDER_ROUTING,
        errorRules: [
          { status: 400, match: [], matchRegex: ["try\\s+elsewhere"], action: "continue" },
        ],
      },
    });
    expect((await call(setup.apiKey.key, { ...hello, model: setup.slug })).status).toBe(200);
    expect(hits.get(setup.keys[1]!)).toBe(1);
  });

  test("a capability gap fails over to a supporting provider; universal errors still stop", async () => {
    const setup = await gateway([{ kind: "ok", text: "first" }]);
    // A second provider for the same model whose connector accepts cache directives.
    const secondKey = `sk-${crypto.randomUUID()}`;
    behaviours.set(secondKey, { kind: "ok", text: "second" });
    await setup.owner.caller.gateway.providers.import({
      workspace: setup.workspace,
      provider: {
        slug: "q",
        name: "FakeRouter",
        npm: "@openrouter/ai-sdk-provider",
        env: ["API_KEY"],
        api: `http://127.0.0.1:${upstream.port}/v1`,
      },
      models: [model(setup.slug)],
    });
    const { id: secondCredential } = await setup.owner.caller.gateway.credentials.create({
      workspace: setup.workspace,
      provider: "q",
      values: { API_KEY: secondKey },
    });
    await setup.owner.caller.gateway.routing.setSettings({
      workspace: setup.workspace,
      settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first" },
    });

    const cached = {
      model: setup.slug,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
        },
      ],
    };
    const response = await call(setup.apiKey.key, cached);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletions_NotStreaming_ResponseBody_Type;
    expect(body.provider).toBe("q");
    expect(body.choices[0]?.message.content).toBe("second");
    // The capability check precedes dispatch, so the first provider was never called.
    expect(hits.get(setup.keys[0]!)).toBeUndefined();
    expect(hits.get(secondKey)).toBe(1);
    expect(await completionsOf(setup.apiKey.id)).toMatchObject([
      { provider: "q", credentialId: secondCredential },
    ]);
    // A capability gap is not a provider fault: no cooldown is recorded for it.
    const { cooldowns } = await setup.owner.caller.gateway.routing.configuration({
      workspace: setup.workspace,
    });
    expect(cooldowns).toEqual([]);

    // A universal request error still stops at the first provider.
    const universal = await call(setup.apiKey.key, { ...hello, model: setup.slug, n: 2 });
    expect(universal.status).toBe(400);
    expect(await universal.json()).toMatchObject({
      error: { message: "Only n=1 is supported." },
    });
    expect(hits.get(setup.keys[0]!)).toBeUndefined();
    expect(hits.get(secondKey)).toBe(1);
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(1);
  });

  test("when every provider lacks a capability the request answers 400 with its message", async () => {
    const setup = await gateway([{ kind: "ok" }]);
    const response = await call(setup.apiKey.key, {
      model: setup.slug,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
        },
      ],
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: "Explicit cache directives are not supported by this provider." },
    });
    expect(hits.get(setup.keys[0]!)).toBeUndefined();
    expect(await completionsOf(setup.apiKey.id)).toEqual([]);
  });
});

describe("gateway.routing procedures", () => {
  test("owner only: member FORBIDDEN, stranger NOT_FOUND, anonymous UNAUTHORIZED", async () => {
    const setup = await gateway([{ kind: "ok" }]);
    const { workspace } = setup;
    const calls: Array<[string, (caller: Caller) => Promise<unknown>]> = [
      ["configuration", (caller) => caller.gateway.routing.configuration({ workspace })],
      [
        "setSettings",
        (caller) =>
          caller.gateway.routing.setSettings({ workspace, settings: DEFAULT_ROUTING_SETTINGS }),
      ],
      [
        "setProviderRouting",
        (caller) =>
          caller.gateway.routing.setProviderRouting({
            workspace,
            provider: "p",
            routing: DEFAULT_PROVIDER_ROUTING,
          }),
      ],
      [
        "resetCooldown",
        (caller) => caller.gateway.routing.resetCooldown({ workspace, provider: "p" }),
      ],
    ];
    for (const [name, run] of calls) {
      await expect(run(setup.member.caller), name).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(run(setup.stranger.caller), name).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(run(anonymous), name).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await run(setup.owner.caller);
    }

    expect(await setup.owner.caller.gateway.routing.configuration({ workspace })).toMatchObject({
      settings: DEFAULT_ROUTING_SETTINGS,
      providers: [
        {
          slug: "p",
          name: "Fake",
          enabled: true,
          routing: DEFAULT_PROVIDER_ROUTING,
          credentials: [{ id: setup.credentialIds[0], enabled: true, priority: 0, weight: 1 }],
        },
      ],
      cooldowns: [],
    });
  });

  test("invalid values and foreign credentials are rejected", async () => {
    const setup = await gateway([{ kind: "ok" }]);
    const other = await gateway([{ kind: "ok" }]);
    const { owner, workspace } = setup;
    await expect(
      owner.caller.gateway.routing.setSettings({
        workspace,
        settings: { ...DEFAULT_ROUTING_SETTINGS, requestRetry: 11 },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      owner.caller.gateway.routing.setProviderRouting({
        workspace,
        provider: "p",
        routing: {
          ...DEFAULT_PROVIDER_ROUTING,
          errorRules: [{ status: 500, match: [], matchRegex: ["("], action: "stop" }],
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      owner.caller.gateway.routing.setProviderRouting({
        workspace,
        provider: "p",
        routing: DEFAULT_PROVIDER_ROUTING,
        credentials: [{ credential: other.credentialIds[0]!, priority: 5, weight: 1 }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      owner.caller.gateway.routing.setProviderRouting({
        workspace,
        provider: "missing",
        routing: DEFAULT_PROVIDER_ROUTING,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await owner.caller.gateway.routing.setProviderRouting({
      workspace,
      provider: "p",
      routing: { ...DEFAULT_PROVIDER_ROUTING, priority: 3, modelLevelCooling: true },
      credentials: [{ credential: setup.credentialIds[0]!, priority: 7, weight: 2 }],
    });
    expect(await owner.caller.gateway.routing.configuration({ workspace })).toMatchObject({
      providers: [
        {
          routing: { priority: 3, modelLevelCooling: true },
          credentials: [{ priority: 7, weight: 2 }],
        },
      ],
    });
  });
});
