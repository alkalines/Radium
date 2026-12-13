import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { DEFAULT_PROVIDER_ROUTING, DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";
import { eq } from "drizzle-orm";
import type { Server } from "bun";

import { chatCompletions } from "gateway/db/schema/gateway";
import { telemetryRequests } from "observability/db/schema/telemetry";
import { createApp } from "../http/app";
import type { Database } from "platform/ports/types";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { appRouter } from "../trpc/router";

/**
 * Multi-protocol Gateway surfaces against fake upstreams: an OpenAI-compatible chat-completions
 * server (keyed behaviours like `gateway.test.ts`) and a fake Google Interactions server. Each
 * credential key names its behaviour, and `hits` counts requests per key.
 */
type Behaviour =
  | { kind: "ok"; text?: string }
  | { kind: "tool" }
  | { kind: "error"; status: number; body: string }
  | { kind: "streamError"; text?: string }
  | { kind: "reject" };
const behaviours = new Map<string, Behaviour>();
const hits = new Map<string, number>();
let upstream: Server<undefined>;
let googleUpstream: Server<undefined>;

const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

function completionJson(text: string) {
  return {
    id: "upstream-1",
    object: "chat.completion",
    created: 1,
    model: "upstream-model",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage,
  };
}

function toolCompletionJson() {
  return {
    id: "upstream-1",
    object: "chat.completion",
    created: 1,
    model: "upstream-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "lookup", arguments: '{"n":1}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage,
  };
}

function completionStream(text: string) {
  const chunk = (delta: object, finish: string | null, usageBody?: object) =>
    `data: ${JSON.stringify({
      id: "upstream-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "upstream-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usageBody ? { usage: usageBody } : {}),
    })}\n\n`;
  return (
    chunk({ role: "assistant", content: text }, null) +
    chunk({}, "stop", usage) +
    "data: [DONE]\n\n"
  );
}

function toolCompletionStream() {
  const chunk = (delta: object, finish: string | null, usageBody?: object) =>
    `data: ${JSON.stringify({
      id: "upstream-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "upstream-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usageBody ? { usage: usageBody } : {}),
    })}\n\n`;
  return (
    chunk(
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: "" } },
        ],
      },
      null,
    ) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"n":1}' } }] }, null) +
    chunk({}, "tool_calls", usage) +
    "data: [DONE]\n\n"
  );
}

function failingStream(text: string) {
  const first = `data: ${JSON.stringify({
    id: "upstream-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "upstream-model",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  })}\n\n`;
  // Pull-based: the first chunk is consumed before the malformed second frame fails parsing,
  // so the failure lands after output started (a socket error would race the SDK's reader).
  let step = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      step++;
      if (step === 1) controller.enqueue(new TextEncoder().encode(first));
      else if (step === 2) controller.enqueue(new TextEncoder().encode("data: {invalid json}\n\n"));
      else controller.close();
    },
  });
}

const googleUsage = {
  total_tokens: 15,
  total_input_tokens: 10,
  total_output_tokens: 5,
  total_thought_tokens: 2,
  total_cached_tokens: 0,
};

function googleInteraction(text: string, model: string) {
  return {
    id: "v1_fake-1",
    object: "interaction",
    model,
    status: "completed",
    created: "2026-01-01T00:00:00Z",
    updated: "2026-01-01T00:00:00Z",
    steps: [
      {
        type: "thought",
        signature: "sig-fake",
        summary: [{ type: "text", text: "thinking" }],
      },
      { type: "model_output", content: [{ type: "text", text }] },
    ],
    usage: googleUsage,
  };
}

function googleStream(text: string, model: string) {
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return (
    frame("interaction.created", {
      event_type: "interaction.created",
      interaction: { id: "v1_fake-1", status: "in_progress", object: "interaction", model },
    }) +
    frame("step.start", { event_type: "step.start", index: 0, step: { type: "model_output" } }) +
    frame("step.delta", {
      event_type: "step.delta",
      index: 0,
      delta: { type: "text", text },
    }) +
    frame("step.stop", { event_type: "step.stop", index: 0 }) +
    frame("interaction.completed", {
      event_type: "interaction.completed",
      interaction: {
        id: "v1_fake-1",
        status: "completed",
        object: "interaction",
        model,
        usage: googleUsage,
      },
    }) +
    "event: done\ndata: [DONE]\n\n"
  );
}

let app: ReturnType<typeof createApp>;
let db: Database;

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
          headers: { "content-type": "application/json" },
        });
      }
      if (behaviour.kind === "tool") {
        return body.stream
          ? new Response(toolCompletionStream(), {
              headers: { "content-type": "text/event-stream" },
            })
          : Response.json(toolCompletionJson());
      }
      const text =
        behaviour.kind === "ok" || behaviour.kind === "streamError"
          ? (behaviour.text ?? "Hello there")
          : "Hello there";
      if (behaviour.kind === "streamError") {
        return new Response(failingStream(text), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (body.stream) {
        return new Response(completionStream(text), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json(completionJson(text));
    },
  });
  googleUpstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const key = request.headers.get("x-goog-api-key") ?? "";
      hits.set(key, (hits.get(key) ?? 0) + 1);
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/interactions")) {
        return Response.json(
          { error: { code: 404, message: "not found", status: "NOT_FOUND" } },
          { status: 404 },
        );
      }
      const body = (await request.json()) as { model?: string; stream?: boolean };
      const behaviour = behaviours.get(key) ?? { kind: "error", status: 401, body: "{}" };
      if (behaviour.kind === "reject") {
        return Response.json(
          {
            error: {
              code: 400,
              message: "Model is not supported for interactions",
              status: "INVALID_ARGUMENT",
            },
          },
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      if (behaviour.kind === "error") {
        return new Response(behaviour.body, {
          status: behaviour.status,
          headers: { "content-type": "application/json" },
        });
      }
      const text =
        behaviour.kind === "ok" ? (behaviour.text ?? "Hello from Gemini") : "Hello from Gemini";
      const model = body.model ?? "gemini-x";
      if (body.stream) {
        return new Response(googleStream(text, model), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json(googleInteraction(text, model));
    },
  });
  db = (await getTestServices()).ports.db;
  app = createApp(getTestServices);
});

afterAll(() => {
  upstream.stop(true);
  googleUpstream.stop(true);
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

type Setup = {
  owner: Awaited<ReturnType<typeof signedIn>>;
  workspace: string;
  slug: string;
  keys: string[];
  credentialIds: string[];
  apiKey: { id: string; key: string };
};

/** A workspace with one OpenAI-compatible provider `p` offering a fresh model. */
async function openAIWorkspace(credentials: Behaviour[]): Promise<Setup> {
  const owner = await signedIn();
  const { id: workspace } = await owner.caller.workspaces.create();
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
  return { owner, workspace, slug, keys, credentialIds, apiKey };
}

/** The same workspace plus a Google provider `g` offering the same model through Interactions. */
async function addGoogleProvider(setup: Setup, credentials: Behaviour[]) {
  await setup.owner.caller.gateway.providers.import({
    workspace: setup.workspace,
    provider: {
      slug: "g",
      name: "Fake Google",
      npm: "@ai-sdk/google",
      env: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      api: `http://127.0.0.1:${googleUpstream.port}/v1beta`,
    },
    models: [model(setup.slug)],
  });
  const googleKeys: string[] = [];
  const googleCredentialIds: string[] = [];
  for (const behaviour of credentials) {
    const key = `AIza-${crypto.randomUUID()}`;
    behaviours.set(key, behaviour);
    googleKeys.push(key);
    const { id } = await setup.owner.caller.gateway.credentials.create({
      workspace: setup.workspace,
      provider: "g",
      values: { GOOGLE_GENERATIVE_AI_API_KEY: key },
    });
    googleCredentialIds.push(id);
  }
  return { keys: googleKeys, credentialIds: googleCredentialIds };
}

async function fillFirst(setup: Setup, provider: string, firstCredential: string) {
  await setup.owner.caller.gateway.routing.setSettings({
    workspace: setup.workspace,
    settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first" },
  });
  await setup.owner.caller.gateway.routing.setProviderRouting({
    workspace: setup.workspace,
    provider,
    routing: DEFAULT_PROVIDER_ROUTING,
    credentials: [{ credential: firstCredential, priority: 1, weight: 1 }],
  });
}

function post(path: string, apiKey: string, body: unknown, headers: Record<string, string> = {}) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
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

function postKey(path: string, apiKey: string, body: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function get(path: string, apiKey: string, headers: Record<string, string> = {}) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${apiKey}`, ...headers },
    }),
  );
}

async function completionsOf(apiKeyId: string) {
  return await db.select().from(chatCompletions).where(eq(chatCompletions.apiKeyId, apiKeyId));
}

function sseEvents(text: string) {
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const lines = frame.split("\n");
      const event = lines.find((line) => line.startsWith("event: "))?.slice("event: ".length);
      const data = lines.find((line) => line.startsWith("data: "))?.slice("data: ".length);
      return {
        event,
        data: data && data !== "[DONE]" ? (JSON.parse(data) as Record<string, unknown>) : data,
      };
    });
}

describe("Anthropic Messages surface", () => {
  test("streaming Messages request (x-api-key, no max_tokens) streams events and records one usage row", async () => {
    const setup = await openAIWorkspace([{ kind: "ok", text: "Hello there" }]);
    const response = await postKey("/api/anthropic/v1/messages", setup.apiKey.key, {
      model: setup.slug,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
    expect(response.status).toBe(200);
    const events = sseEvents(await response.text());
    expect(events.map((event) => event.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    const delta = events[2]?.data as { delta: { text: string } };
    expect(delta.delta.text).toBe("Hello there");

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "p", streamed: true, completionTokens: 5 });
    expect(hits.get(setup.keys[0]!)).toBe(1);
  });

  test("non-streaming Messages request returns a Message and records usage", async () => {
    const setup = await openAIWorkspace([{ kind: "ok", text: "Hi!" }]);
    const response = await post("/api/anthropic/v1/messages", setup.apiKey.key, {
      model: setup.slug,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      type: string;
      role: string;
      content: Array<{ type: string; text?: string }>;
      stop_reason: string;
      usage: { input_tokens: number; output_tokens: number };
    };
    expect(body.type).toBe("message");
    expect(body.role).toBe("assistant");
    expect(body.content).toEqual([{ type: "text", text: "Hi!" }]);
    expect(body.stop_reason).toBe("end_turn");
    expect(body.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 });
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(1);
  });

  test("revoked key is refused with 401 on both Anthropic credential headers without upstream contact", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    const body = { model: setup.slug, messages: [{ role: "user", content: "hi" }] };
    expect((await postKey("/api/anthropic/v1/messages", setup.apiKey.key, body)).status).toBe(200);
    await setup.owner.caller.gateway.keys.revoke({
      workspace: setup.workspace,
      key: setup.apiKey.id,
    });
    const viaKey = await postKey("/api/anthropic/v1/messages", setup.apiKey.key, body);
    expect(viaKey.status).toBe(401);
    expect(await viaKey.json()).toMatchObject({
      type: "error",
      error: { type: "authentication_error", message: "The Authorization is invalid!" },
    });
    const viaBearer = await post("/api/anthropic/v1/messages", setup.apiKey.key, body);
    expect(viaBearer.status).toBe(401);
    expect(await viaBearer.json()).toMatchObject({ type: "error" });
    expect(hits.get(setup.keys[0]!)).toBe(1);
  });

  test("Anthropic models listing carries the routable set for x-api-key callers", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    const response = await get("/api/anthropic/v1/models", "", {
      authorization: "",
      "x-api-key": setup.apiKey.key,
    });
    // Replace the empty Bearer with x-api-key (the helper always sets Authorization).
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; type: string; max_tokens: number }>;
      has_more: boolean;
    };
    expect(body.data).toMatchObject([{ id: setup.slug, type: "model", max_tokens: 4096 }]);
    expect(body.has_more).toBe(false);
  });
});

describe("OpenAI Responses surface", () => {
  test("non-streaming Responses request returns a function_call item and records usage", async () => {
    const setup = await openAIWorkspace([{ kind: "tool" }]);
    const response = await post("/api/openai/v1/responses", setup.apiKey.key, {
      model: setup.slug,
      input: "look it up",
      tools: [
        {
          type: "function",
          name: "lookup",
          parameters: { type: "object", properties: { n: { type: "number" } } },
        },
      ],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      object: string;
      status: string;
      output: Array<{ type: string; call_id?: string; name?: string; arguments?: string }>;
    };
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.output).toHaveLength(1);
    expect(body.output[0]).toMatchObject({
      type: "function_call",
      call_id: "call-1",
      name: "lookup",
      arguments: '{"n":1}',
    });
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(1);
  });

  test("streaming Responses request emits typed events ending in response.completed", async () => {
    const setup = await openAIWorkspace([{ kind: "ok", text: "Streamed" }]);
    const response = await post("/api/openai/v1/responses", setup.apiKey.key, {
      model: setup.slug,
      input: "hi",
      stream: true,
    });
    expect(response.status).toBe(200);
    const events = sseEvents(await response.text());
    const names = events.map((event) => {
      const data = event.data;
      if (!data || typeof data !== "object" || typeof data.type !== "string") {
        throw new Error("bad event frame");
      }
      return data.type;
    });
    expect(names[0]).toBe("response.created");
    expect(names.at(-1)).toBe("response.completed");
    expect(names).toContain("response.output_text.delta");
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(1);
  });

  test("previous_response_id and store:true are refused with explicit 400s and no upstream contact", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    for (const extra of [{ previous_response_id: "resp_1" }, { store: true }]) {
      const response = await post("/api/openai/v1/responses", setup.apiKey.key, {
        model: setup.slug,
        input: "hi",
        ...extra,
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { message: string; code: number } };
      expect(body.error.message).toContain(Object.keys(extra)[0]!);
      expect(body.error.code).toBe(400);
    }
    expect(hits.get(setup.keys[0]!)).toBeUndefined();
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(0);
  });
});

describe("Gemini Interactions surface", () => {
  test("Interactions request returns steps (thought + model_output) and records usage", async () => {
    const setup = await openAIWorkspace([]);
    const google = await addGoogleProvider(setup, [{ kind: "ok", text: "Hello from Gemini" }]);
    const response = await post("/api/google/v1beta/interactions", setup.apiKey.key, {
      model: setup.slug,
      input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      object: string;
      status: string;
      steps: Array<{ type: string; content?: Array<{ text?: string }> }>;
    };
    expect(body.object).toBe("interaction");
    expect(body.status).toBe("completed");
    // The SDK always streams upstream, so the fake's SSE steps are what assemble here.
    expect(body.steps.map((step) => step.type)).toEqual(["model_output"]);
    expect(body.steps[0]?.content?.[0]?.text).toBe("Hello from Gemini");

    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.provider).toBe("g");
    expect(rows[0]?.credentialId).toBe(google.credentialIds[0]);
    expect(hits.get(google.keys[0]!)).toBe(1);
  });

  test("streaming Interactions request emits step events and records usage", async () => {
    const setup = await openAIWorkspace([]);
    await addGoogleProvider(setup, [{ kind: "ok", text: "Streamed hello" }]);
    const response = await post("/api/google/v1beta/interactions", setup.apiKey.key, {
      model: setup.slug,
      input: "hi",
      stream: true,
    });
    expect(response.status).toBe(200);
    const events = sseEvents(await response.text());
    const names = events.map((event) => {
      const data = event.data;
      if (data && typeof data === "object" && typeof data.event_type === "string") {
        return data.event_type;
      }
      return event.event;
    });
    expect(names[0]).toBe("interaction.created");
    expect(names).toContain("step.delta");
    expect(names.at(-2)).toBe("interaction.completed");
    expect(names.at(-1)).toBe("done");
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(1);
  });

  test("previous_interaction_id and background are refused with Google-envelope 400s", async () => {
    const setup = await openAIWorkspace([]);
    const google = await addGoogleProvider(setup, [{ kind: "ok" }]);
    for (const extra of [{ previous_interaction_id: "v1_x" }, { background: true }]) {
      const response = await post("/api/google/v1beta/interactions", setup.apiKey.key, {
        model: setup.slug,
        input: "hi",
        ...extra,
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        error: { message: string; code: number; status: string };
      };
      expect(body.error.message).toContain(Object.keys(extra)[0]!);
      expect(body.error.code).toBe(400);
      expect(body.error.status).toBe("INVALID_ARGUMENT");
    }
    expect(hits.get(google.keys[0]!)).toBeUndefined();
  });

  test("an upstream rejection of the Interactions shape fails over to the next credential", async () => {
    const setup = await openAIWorkspace([]);
    const google = await addGoogleProvider(setup, [{ kind: "reject" }, { kind: "ok" }]);
    await fillFirst(setup, "g", google.credentialIds[0]!);
    const response = await post("/api/google/v1beta/interactions", setup.apiKey.key, {
      model: setup.slug,
      input: "hi",
    });
    expect(response.status).toBe(200);
    expect(hits.get(google.keys[0]!)).toBe(1);
    expect(hits.get(google.keys[1]!)).toBe(1);
    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.credentialId).toBe(google.credentialIds[1]);
  });
});

describe("cross-surface guarantees", () => {
  test("revocation after a Chat Completions call applies on every surface", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    const google = await addGoogleProvider(setup, [{ kind: "ok" }]);
    expect(
      (
        await post("/api/openai/v1/chat/completions", setup.apiKey.key, {
          model: setup.slug,
          messages: [{ role: "user", content: "hi" }],
        })
      ).status,
    ).toBe(200);
    // Either provider may have served it; revocation must freeze both upstreams' hit counts.
    const hitsBefore = [setup.keys[0]!, google.keys[0]!].map((key) => hits.get(key) ?? 0);
    expect(hitsBefore[0]! + hitsBefore[1]!).toBe(1);

    await setup.owner.caller.gateway.keys.revoke({
      workspace: setup.workspace,
      key: setup.apiKey.id,
    });
    const surfaces: Array<[string, Record<string, unknown>]> = [
      [
        "/api/anthropic/v1/messages",
        { model: setup.slug, messages: [{ role: "user", content: "hi" }] },
      ],
      ["/api/openai/v1/responses", { model: setup.slug, input: "hi" }],
      ["/api/google/v1beta/interactions", { model: setup.slug, input: "hi" }],
    ];
    for (const [path, body] of surfaces) {
      expect((await post(path, setup.apiKey.key, body)).status).toBe(401);
    }
    expect([setup.keys[0]!, google.keys[0]!].map((key) => hits.get(key) ?? 0)).toEqual(hitsBefore);
  });

  test("tombstoned providers disappear from every listing and are refused on every surface", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    const google = await addGoogleProvider(setup, [{ kind: "ok" }]);

    await setup.owner.caller.gateway.providers.remove({ workspace: setup.workspace, slug: "p" });
    await setup.owner.caller.gateway.providers.remove({ workspace: setup.workspace, slug: "g" });
    const openaiModels = (await (await get("/api/openai/v1/models", setup.apiKey.key)).json()) as {
      data: unknown[];
    };
    const anthropicModels = (await (
      await get("/api/anthropic/v1/models", setup.apiKey.key)
    ).json()) as { data: unknown[] };
    expect(openaiModels.data).toEqual([]);
    expect(anthropicModels.data).toEqual([]);
    expect(
      (
        await post("/api/anthropic/v1/messages", setup.apiKey.key, {
          model: setup.slug,
          messages: [{ role: "user", content: "hi" }],
        })
      ).status,
    ).toBe(400);
    expect(
      (await post("/api/openai/v1/responses", setup.apiKey.key, { model: setup.slug, input: "hi" }))
        .status,
    ).toBe(400);
    expect(
      (
        await post("/api/google/v1beta/interactions", setup.apiKey.key, {
          model: setup.slug,
          input: "hi",
        })
      ).status,
    ).toBe(400);
    expect(hits.get(setup.keys[0]!)).toBeUndefined();
    expect(hits.get(google.keys[0]!)).toBeUndefined();
  });

  test("a pre-payload 429 cools down and fails over; a mid-stream failure is never retried", async () => {
    const limited = await openAIWorkspace([
      { kind: "error", status: 429, body: JSON.stringify({ error: { message: "slow down" } }) },
      { kind: "ok", text: "second" },
    ]);
    await fillFirst(limited, "p", limited.credentialIds[0]!);
    const failover = await postKey("/api/anthropic/v1/messages", limited.apiKey.key, {
      model: limited.slug,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
    expect(failover.status).toBe(200);
    const failoverText = await failover.text();
    expect(failoverText).toContain("second");
    expect(failoverText).toContain("message_stop");
    expect(hits.get(limited.keys[0]!)).toBe(1);
    expect(hits.get(limited.keys[1]!)).toBe(1);
    const { cooldowns } = await limited.owner.caller.gateway.routing.configuration({
      workspace: limited.workspace,
    });
    expect(cooldowns).toMatchObject([{ credential: limited.credentialIds[0], reason: "quota" }]);

    const broken = await openAIWorkspace([
      { kind: "streamError", text: "partial" },
      { kind: "ok", text: "second" },
    ]);
    await fillFirst(broken, "p", broken.credentialIds[0]!);
    const midStream = await postKey("/api/anthropic/v1/messages", broken.apiKey.key, {
      model: broken.slug,
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
    expect(midStream.status).toBe(200);
    const midText = await midStream.text();
    expect(midText).toContain("partial");
    expect(midText).toContain("event: error");
    expect(midText).not.toContain("message_stop");
    // Output already started: the second credential is never tried.
    expect(hits.get(broken.keys[0]!)).toBe(1);
    expect(hits.get(broken.keys[1]!)).toBeUndefined();
  });

  test("capture on records a Responses request with attempts; capture off stores nothing but usage", async () => {
    const captured = await openAIWorkspace([
      { kind: "error", status: 429, body: JSON.stringify({ error: { message: "slow down" } }) },
      { kind: "ok", text: "second" },
    ]);
    await fillFirst(captured, "p", captured.credentialIds[0]!);
    await captured.owner.caller.telemetry.setSettings({
      workspace: captured.workspace,
      enabled: true,
      recordInputs: true,
      recordOutputs: true,
    });
    const response = await post("/api/openai/v1/responses", captured.apiKey.key, {
      model: captured.slug,
      input: "hi",
    });
    expect(response.status).toBe(200);
    await response.json();
    const rows = await db
      .select()
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, captured.workspace));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("ok");
    expect(rows[0]?.attempts.map((attempt) => attempt.provider)).toEqual(["p", "p"]);
    expect(rows[0]?.paramsBlobId).not.toBeNull();
    expect(rows[0]?.outputNodeId).not.toBeNull();
    // No fabricated input transcript nodes: the request had no Chat Completions messages.
    expect(rows[0]?.inputNodeId).toBeNull();

    const uncaptured = await openAIWorkspace([{ kind: "ok" }]);
    const offResponse = await post("/api/anthropic/v1/messages", uncaptured.apiKey.key, {
      model: uncaptured.slug,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(offResponse.status).toBe(200);
    await offResponse.json();
    const offRows = await db
      .select()
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, uncaptured.workspace));
    expect(offRows).toHaveLength(0);
    expect(await completionsOf(uncaptured.apiKey.id)).toHaveLength(1);
  });
});
