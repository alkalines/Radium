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
  | { kind: "openingError" }
  | { kind: "reject" };
const behaviours = new Map<string, Behaviour>();
const hits = new Map<string, number>();
const googleStorage = new Map<string, boolean | undefined>();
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
  total_tokens: 17,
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
      const body = (await request.json()) as { model?: string; stream?: boolean; store?: boolean };
      googleStorage.set(key, body.store);
      const behaviour = behaviours.get(key) ?? { kind: "error", status: 401, body: "{}" };
      if (behaviour.kind === "openingError") {
        const frames = [
          {
            event_type: "interaction.created",
            interaction: {
              id: "early-id",
              status: "in_progress",
              object: "interaction",
              model: body.model,
            },
          },
          { event_type: "step.start", index: 0, step: { type: "thought" } },
          {
            event_type: "error",
            error: { code: 500, status: "INTERNAL", message: "failed before first token" },
          },
        ];
        return new Response(
          frames
            .map((frame) => `event: ${frame.event_type}\ndata: ${JSON.stringify(frame)}\n\n`)
            .join(""),
          {
            headers: { "content-type": "text/event-stream" },
          },
        );
      }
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
    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ providerGenId: "upstream-1", finishReason: "tool_calls" });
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
    expect(events.map(({ data }) => typeof data === "object" && data?.sequence_number)).toEqual(
      events.map((_, index) => index),
    );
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
      store: false,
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
    expect(googleStorage.get(google.keys[0]!)).toBe(false);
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
    for (const extra of [
      { previous_interaction_id: "v1_x" },
      { background: true },
      { store: true },
    ]) {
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
    expect(await (await get("/api/google/v1beta/models", setup.apiKey.key)).json()).toEqual({
      models: [],
    });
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

  const surfaces = [
    {
      path: "/api/openai/v1/chat/completions",
      input: { messages: [{ role: "user", content: "hi" }] },
      terminal: "[DONE]",
    },
    {
      path: "/api/anthropic/v1/messages",
      input: { messages: [{ role: "user", content: "hi" }] },
      terminal: "message_stop",
    },
    { path: "/api/openai/v1/responses", input: { input: "hi" }, terminal: "response.completed" },
    {
      path: "/api/google/v1beta/interactions",
      input: { input: "hi" },
      terminal: "interaction.completed",
    },
  ];

  for (const { path, input, terminal } of surfaces) {
    test(`${path}: failover before output, never after output`, async () => {
      const limited = await openAIWorkspace([
        { kind: "error", status: 429, body: JSON.stringify({ error: { message: "slow down" } }) },
        { kind: "ok", text: "second" },
      ]);
      await fillFirst(limited, "p", limited.credentialIds[0]!);
      const failover = await post(path, limited.apiKey.key, {
        model: limited.slug,
        ...input,
        stream: true,
      });
      expect(failover.status).toBe(200);
      const failoverText = await failover.text();
      expect(failoverText).toContain("second");
      expect(failoverText).toContain(terminal);
      expect(await completionsOf(limited.apiKey.id)).toHaveLength(1);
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
      const midStream = await post(path, broken.apiKey.key, {
        model: broken.slug,
        ...input,
        stream: true,
      });
      expect(midStream.status).toBe(200);
      const midText = await midStream.text();
      expect(midText).toContain("partial");
      expect(midText).toContain("error");
      expect(midText).not.toContain(terminal);
      expect(await completionsOf(broken.apiKey.id)).toHaveLength(1);
      // Output already started: the second credential is never tried.
      expect(hits.get(broken.keys[0]!)).toBe(1);
      expect(hits.get(broken.keys[1]!)).toBeUndefined();
    });

    test(`${path}: capture records attempts only when enabled`, async () => {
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
      const response = await post(path, captured.apiKey.key, {
        model: captured.slug,
        ...input,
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
      if (path.endsWith("/chat/completions")) expect(rows[0]?.inputNodeId).not.toBeNull();
      else expect(rows[0]?.inputNodeId).toBeNull();

      const uncaptured = await openAIWorkspace([{ kind: "ok" }]);
      const offResponse = await post(path, uncaptured.apiKey.key, {
        model: uncaptured.slug,
        ...input,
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

    test(`${path}: provider restrictions survive fallback, opt-in metadata identifies the winner`, async () => {
      const setup = await openAIWorkspace([{ kind: "ok" }]);
      const base = {
        ...input,
        models: ["unknown-primary", setup.slug],
        session_id: "test-session",
      };
      const blocked = await post(path, setup.apiKey.key, {
        ...base,
        provider: { only: ["not-p"] },
      });
      expect(blocked.status).toBe(400);
      expect(hits.get(setup.keys[0]!)).toBeUndefined();
      const response = await post(
        path,
        setup.apiKey.key,
        { ...base, provider: { only: ["p"] } },
        { "x-openrouter-metadata": "enabled" },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        model: setup.slug,
        openrouter_metadata: {
          requested: "unknown-primary",
          strategy: "fallback",
          endpoints: { available: [{ provider: "p", selected: true }] },
        },
      });
      const rows = await completionsOf(setup.apiKey.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.clientSession).toBe("test-session");
    });

    test(`${path}: stateless Google upstream even when store is omitted`, async () => {
      const setup = await openAIWorkspace([]);
      const google = await addGoogleProvider(setup, [{ kind: "ok" }]);
      const response = await post(
        path,
        setup.apiKey.key,
        { ...input, model: setup.slug, stream: true },
        { "x-openrouter-metadata": "enabled" },
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain(terminal);
      expect(text).toContain('"openrouter_metadata"');
      expect(googleStorage.get(google.keys[0]!)).toBe(false);
    });
  }

  test("authenticated state refusals are captured without attempts", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    await setup.owner.caller.telemetry.setSettings({
      workspace: setup.workspace,
      enabled: true,
      recordInputs: false,
      recordOutputs: false,
    });
    for (const path of ["/api/openai/v1/responses", "/api/google/v1beta/interactions"]) {
      const response = await post(path, setup.apiKey.key, {
        model: setup.slug,
        input: "hi",
        store: true,
      });
      expect(response.status).toBe(400);
    }
    const rows = await db
      .select()
      .from(telemetryRequests)
      .where(eq(telemetryRequests.workspaceId, setup.workspace));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ status: "error", attempts: [] });
    expect(hits.get(setup.keys[0]!)).toBeUndefined();
  });

  test("failure after opening but before a delta records the committed attempt once", async () => {
    const setup = await openAIWorkspace([]);
    const google = await addGoogleProvider(setup, [{ kind: "openingError" }, { kind: "ok" }]);
    await fillFirst(setup, "g", google.credentialIds[0]!);
    const response = await post("/api/google/v1beta/interactions", setup.apiKey.key, {
      model: setup.slug,
      input: "hi",
      stream: true,
    });
    const text = await response.text();
    expect(text).toContain("event: interaction.created");
    expect(text).toContain("event: error");
    expect(hits.get(google.keys[1]!)).toBeUndefined();
    const rows = await completionsOf(setup.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ providerGenId: "early-id", finishReason: "error" });
  });

  test("model discovery pages move across the same routable set in both directions", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    const other = `m-${crypto.randomUUID()}`;
    await setup.owner.caller.gateway.providers.import({
      workspace: setup.workspace,
      provider: {
        slug: "p",
        name: "Fake",
        npm: "@ai-sdk/openai-compatible",
        env: ["API_KEY"],
        api: `http://127.0.0.1:${upstream.port}/v1`,
      },
      models: [model(setup.slug), model(other)],
    });
    const list = async (query: string) =>
      (await (await get(`/api/anthropic/v1/models?limit=1${query}`, setup.apiKey.key)).json()) as {
        data: { id: string }[];
        has_more: boolean;
      };
    const first = await list("");
    expect(first.has_more).toBe(true);
    const second = await list(`&after_id=${first.data[0]!.id}`);
    expect(second.has_more).toBe(false);
    expect([first.data[0]!.id, second.data[0]!.id].sort()).toEqual([setup.slug, other].sort());
    expect((await list(`&before_id=${second.data[0]!.id}`)).data).toEqual(first.data);
    const google = (await (
      await get("/api/google/v1beta/models?pageSize=1", setup.apiKey.key)
    ).json()) as { nextPageToken: string; models: { baseModelId: string }[] };
    const next = (await (
      await get(
        `/api/google/v1beta/models?pageSize=1&pageToken=${google.nextPageToken}`,
        setup.apiKey.key,
      )
    ).json()) as { models: { baseModelId: string }[] };
    expect([...google.models, ...next.models].map((m) => m.baseModelId).sort()).toEqual(
      [setup.slug, other].sort(),
    );
  });
});

describe("unified /api/v1 namespace", () => {
  test("Responses and Chat Completions aliases answer in wire format and record usage", async () => {
    const setup = await openAIWorkspace([{ kind: "ok", text: "Unified hello" }]);
    const responses = await post("/api/v1/responses", setup.apiKey.key, {
      model: setup.slug,
      input: "hi",
    });
    expect(responses.status).toBe(200);
    const responsesBody = (await responses.json()) as { object: string; status: string };
    expect(responsesBody).toMatchObject({ object: "response", status: "completed" });

    const chat = await post("/api/v1/chat/completions", setup.apiKey.key, {
      model: setup.slug,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(chat.status).toBe(200);
    const chatBody = (await chat.json()) as { choices: Array<{ message: { content: string } }> };
    expect(chatBody.choices[0]?.message.content).toBe("Unified hello");
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(2);
  });

  test("Messages alias accepts x-api-key and records usage like the namespaced route", async () => {
    const setup = await openAIWorkspace([{ kind: "ok", text: "Hi!" }]);
    const response = await postKey("/api/v1/messages", setup.apiKey.key, {
      model: setup.slug,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      type: string;
      content: Array<{ type: string; text?: string }>;
      stop_reason: string;
    };
    expect(body.type).toBe("message");
    expect(body.content).toEqual([{ type: "text", text: "Hi!" }]);
    expect(body.stop_reason).toBe("end_turn");
    expect(await completionsOf(setup.apiKey.id)).toHaveLength(1);
  });

  test("unified models listing negotiates shape by anthropic-version; namespaced routes remain", async () => {
    const setup = await openAIWorkspace([{ kind: "ok" }]);
    const openAiShape = (await (await get("/api/v1/models", setup.apiKey.key)).json()) as {
      object: string;
      data: Array<{ id: string; object: string }>;
    };
    expect(openAiShape.object).toBe("list");
    expect(openAiShape.data).toMatchObject([{ id: setup.slug, object: "model" }]);

    const anthropicShape = (await (
      await get("/api/v1/models", setup.apiKey.key, { "anthropic-version": "2023-06-01" })
    ).json()) as { data: Array<{ id: string; type: string }>; has_more: boolean };
    expect(anthropicShape.data).toMatchObject([{ id: setup.slug, type: "model" }]);
    expect(anthropicShape.has_more).toBe(false);

    const namespaced = (await (await get("/api/openai/v1/models", setup.apiKey.key)).json()) as {
      object: string;
    };
    expect(namespaced.object).toBe("list");
  });
});

test("native retrieval shares list shapes, paging and nondisclosure across namespaces", async () => {
  const { apiKey, slug, workspace, owner } = await openAIWorkspace([{ kind: "ok" }]);
  const other = model(`lab/${crypto.randomUUID()}`);
  other.global.default_parameters = { temperature: 0, top_p: 0.9 };
  await owner.caller.gateway.providers.addModels({ workspace, slug: "p", models: [other] });
  for (const base of ["openai/v1", "anthropic/v1", "google/v1beta", "v1"]) {
    const path = `/api/${base}/models/`;
    const response = await get(path + other.global.slug, apiKey.key);
    expect(response.status).toBe(200);
    const body = await response.json();
    if (base === "google/v1beta")
      expect(body).toMatchObject({ baseModelId: other.global.slug, temperature: 0, topP: 0.9 });
    else if (base === "anthropic/v1")
      expect(body).toMatchObject({
        lifecycle: "active",
        capabilities: { thinking: { supported: false } },
      });
    else expect(body).toMatchObject({ id: other.global.slug, object: "model" });
    expect((await get(path + "unknown", apiKey.key)).status).toBe(404);
  }
  expect(
    await (
      await get(`/api/v1/models/${slug}`, apiKey.key, { "anthropic-version": "2023-06-01" })
    ).json(),
  ).toMatchObject({ display_name: slug });
  for (const [offset, id] of [other.global.slug, slug].sort().entries())
    expect(
      await (await get(`/api/openai/v1/models?limit=1&offset=${offset}`, apiKey.key)).json(),
    ).toMatchObject({ data: [{ id }] });
  for (const query of ["limit=0", "limit=1001", "offset=-1"])
    expect((await get(`/api/v1/models?${query}`, apiKey.key)).status).toBe(400);
  await owner.caller.gateway.providers.setEnabled({ workspace, slug: "p", enabled: false });
  for (const base of ["openai/v1", "anthropic/v1", "google/v1beta", "v1"])
    expect((await get(`/api/${base}/models/${slug}`, apiKey.key)).status).toBe(404);
});
