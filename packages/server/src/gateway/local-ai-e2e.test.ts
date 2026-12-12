import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { localAiOfferKey } from "contracts/gateway/provider";
import { localAiLoadedKey } from "contracts/local-ai/contract";
import { DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";

import { chatCompletions } from "gateway/db/schema/gateway";
import type {
  ChatCompletions_NotStreaming_ResponseBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "gateway/openai/types";
import { createApp } from "../http/app";
import type { Services } from "../http/services";
import { getTestServices } from "../test/auth";
import { keyedTeam, type KeyedTeam } from "../test/chats";
import { certifiedWorker, type TestWorker } from "../test/workers";

/*
 * Fake-engine pull → report → register → completion E2E (local-ai-engines 5.2). The minimal fake
 * OpenAI-compatible upstream below replicates `gateway.test.ts`'s pattern instead of importing it:
 * that suite does not export its harness, and importing a test file would register its cases here.
 * The Worker report and the registration calls mirror what `packages/worker` reports and what the
 * Local AI panel's one-click registration sends (zero pricing, dummy credential).
 */

const UPSTREAM_MODEL_ID = "local-model-x";
const CATALOGUE_SLUG = "local-model-x";
const LOCAL_TEXT = "Local reply";
const CONTEXT = 8192;

function completionJson() {
  return {
    id: "upstream-1",
    object: "chat.completion",
    created: 1,
    model: "upstream-model",
    choices: [
      { index: 0, message: { role: "assistant", content: LOCAL_TEXT }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

function completionStream() {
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
    chunk({ role: "assistant", content: LOCAL_TEXT }, null) +
    chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) +
    "data: [DONE]\n\n"
  );
}

let services: Services;
let app: Hono;
let upstream: Server<undefined>;
let peer: Server<undefined>;
let peerHits = 0;

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { stream?: boolean };
      if (body.stream) {
        return new Response(completionStream(), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json(completionJson());
    },
  });
  // The equal-tier peer of the loaded-preference case: always down, counts every hit.
  peer = Bun.serve({
    port: 0,
    async fetch(request) {
      await request.arrayBuffer();
      peerHits++;
      return Response.json({ error: { message: "peer down" } }, { status: 500 });
    },
  });
  services = await getTestServices();
  app = createApp(getTestServices);
});

afterAll(() => {
  upstream.stop(true);
  peer.stop(true);
});

/** A keyed team with a certified Worker and a workspace Gateway API key. */
async function localSetup() {
  const setup = await keyedTeam();
  const worker = await certifiedWorker(setup);
  const providerSlug = `local-ollama-${worker.id.slice(0, 8)}`;
  const apiKey = await setup.owner.caller.gateway.keys.create({
    workspace: setup.workspace,
    name: "local-ai-e2e",
  });
  return { setup, worker, providerSlug, apiKey, workspace: setup.workspace };
}

/** The bounded report of a Worker whose pull finished and whose model is loaded and serving. */
function reportFor(workerId: string) {
  return {
    workerId,
    observedAt: Date.now(),
    engines: [{ engine: "ollama" as const, available: true }],
    models: [
      {
        engine: "ollama" as const,
        modelId: UPSTREAM_MODEL_ID,
        capabilities: ["chat" as const],
        capabilitiesKnown: true,
        state: "loaded" as const,
        endpoint: {
          url: `http://127.0.0.1:${upstream.port}/v1`,
          kind: "openai-compatible" as const,
          upstreamModelId: UPSTREAM_MODEL_ID,
          contextLength: CONTEXT,
        },
      },
    ],
    operations: [
      {
        clientId: crypto.randomUUID(),
        kind: "pull" as const,
        engine: "ollama" as const,
        modelId: UPSTREAM_MODEL_ID,
        state: "succeeded" as const,
      },
    ],
    actions: [],
    resolutions: [],
    preflights: [],
  };
}

async function reportLoaded(worker: TestWorker) {
  await worker.caller.worker.localAi.report(reportFor(worker.id));
}

/**
 * The panel's one-click registration: an ordinary OpenAI-compatible provider offering the
 * catalogue slug at the reported context and upstream id, explicit zero pricing in every bucket,
 * plus the dummy credential an unauthenticated local engine requires.
 */
async function registerLocalProvider(
  setup: KeyedTeam,
  input: { slug: string; name: string; api: string; upstreamModelId: string },
) {
  await setup.owner.caller.gateway.providers.import({
    workspace: setup.workspace,
    provider: {
      slug: input.slug,
      name: input.name,
      npm: "@ai-sdk/openai-compatible",
      env: ["API_KEY"],
      api: input.api,
      enabled: true,
    },
    models: [
      {
        global: {
          name: input.upstreamModelId,
          slug: CATALOGUE_SLUG,
          launch_date: Date.now(),
          type: "chat",
          description: "",
          reasoning: false,
          features: {},
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["text"],
            tokenizer: "other",
          },
          author: { name: "Ollama", slug: "local-ai" },
        },
        provider: {
          model: CATALOGUE_SLUG,
          upstream_model_id: input.upstreamModelId,
          context: CONTEXT,
          max_output: 0,
          pricing: {
            input: "0",
            output: "0",
            cache_read: "0",
            cache_write: "0",
            cache_write_1h: "0",
          },
          supported_parameters: [],
          moderated: false,
        },
      },
    ],
  });
  const { id } = await setup.owner.caller.gateway.credentials.create({
    workspace: setup.workspace,
    provider: input.slug,
    values: { API_KEY: "local" },
  });
  return id;
}

/** One Radium Local AI offer entry: the catalogue slug at zero pricing, served by `endpoint`. */
function localOfferEntry(endpoint: string) {
  return {
    global: {
      name: UPSTREAM_MODEL_ID,
      slug: CATALOGUE_SLUG,
      launch_date: Date.now(),
      type: "chat" as const,
      description: "",
      reasoning: false,
      features: {},
      architecture: {
        input_modalities: ["text"],
        output_modalities: ["text"],
        tokenizer: "other",
      },
      author: { name: "Ollama", slug: "local-ai" },
    },
    provider: {
      model: CATALOGUE_SLUG,
      upstream_model_id: UPSTREAM_MODEL_ID,
      endpoint,
      context: CONTEXT,
      max_output: 0,
      pricing: {
        input: "0",
        output: "0",
        cache_read: "0",
        cache_write: "0",
        cache_write_1h: "0",
      },
      supported_parameters: [],
      moderated: false,
    },
  };
}

/** Report-then-register setup for the completion cases. */
async function registeredLocal() {
  const local = await localSetup();
  await reportLoaded(local.worker);
  const credentialId = await registerLocalProvider(local.setup, {
    slug: local.providerSlug,
    name: "Ollama on Laptop",
    api: `http://127.0.0.1:${upstream.port}/v1`,
    upstreamModelId: UPSTREAM_MODEL_ID,
  });
  return { ...local, credentialId };
}

function call(apiKey: string, body: Record<string, unknown>) {
  return app.fetch(
    new Request("http://localhost/api/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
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
  return await services.ports.db
    .select()
    .from(chatCompletions)
    .where(eq(chatCompletions.apiKeyId, apiKeyId));
}

const hello = { model: CATALOGUE_SLUG, messages: [{ role: "user", content: "hi" }] };

describe("fake-engine local AI registration", () => {
  test("a loaded report registers nothing; owner registration makes the model routable at the reported context; tombstoning removes it", async () => {
    const { setup, worker, providerSlug, apiKey, workspace } = await localSetup();

    // The Worker reports its pulled, loaded model. Nothing registers automatically.
    await reportLoaded(worker);
    expect(await setup.owner.caller.workers.localAi.state({ workspace })).toMatchObject([
      {
        workerId: worker.id,
        stale: false,
        report: {
          models: [
            {
              modelId: UPSTREAM_MODEL_ID,
              state: "loaded",
              endpoint: { upstreamModelId: UPSTREAM_MODEL_ID, contextLength: CONTEXT },
            },
          ],
        },
      },
    ]);
    expect(await setup.owner.caller.gateway.models.available({ workspace })).toEqual([]);
    const listedBefore: unknown = await (await listModels(apiKey.key)).json();
    expect(listedBefore).toEqual({ object: "list", data: [] });

    await registerLocalProvider(setup, {
      slug: providerSlug,
      name: "Ollama on Laptop",
      api: `http://127.0.0.1:${upstream.port}/v1`,
      upstreamModelId: UPSTREAM_MODEL_ID,
    });

    expect(await setup.owner.caller.gateway.models.available({ workspace })).toMatchObject([
      {
        slug: CATALOGUE_SLUG,
        providers: [
          {
            id: providerSlug,
            model: CATALOGUE_SLUG,
            upstream_model_id: UPSTREAM_MODEL_ID,
            context: CONTEXT,
            pricing: {
              input: "0",
              output: "0",
              cache_read: "0",
              cache_write: "0",
              cache_write_1h: "0",
            },
          },
        ],
      },
    ]);
    const listed: unknown = await (await listModels(apiKey.key)).json();
    expect(listed).toMatchObject({
      object: "list",
      data: [{ id: CATALOGUE_SLUG, context_length: CONTEXT }],
    });

    // The next periodic report writes the loaded marker for the registered offer.
    await reportLoaded(worker);
    const marker = await services.ports.kv.get(
      localAiLoadedKey(workspace, providerSlug, CATALOGUE_SLUG),
    );
    if (!marker) throw new Error("Expected a loaded marker");
    expect(JSON.parse(marker)).toMatchObject({ loadedAt: expect.any(Number) });

    // Tombstoning the local provider removes the model from the routable set.
    await setup.owner.caller.gateway.providers.remove({ workspace, slug: providerSlug });
    expect(await setup.owner.caller.gateway.models.available({ workspace })).toEqual([]);
  });

  test("JSON completion against the fake engine records exactly one zero-cost usage row", async () => {
    const local = await registeredLocal();
    const response = await call(local.apiKey.key, hello);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletions_NotStreaming_ResponseBody_Type;
    expect(body.provider).toBe(local.providerSlug);
    expect(body.choices[0]?.message.content).toBe(LOCAL_TEXT);

    const rows = await completionsOf(local.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workspaceId: local.workspace,
      provider: local.providerSlug,
      credentialId: local.credentialId,
      streamed: false,
      canceled: false,
      genId: body.id,
      promptTokens: 10,
      completionTokens: 5,
      cost: 0,
      estimatedCost: 0,
    });
  });

  test("SSE completion against the fake engine records exactly one zero-cost usage row", async () => {
    const local = await registeredLocal();
    const response = await call(local.apiKey.key, { ...hello, stream: true });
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
    expect(chunks.every((chunk) => chunk.provider === local.providerSlug)).toBe(true);
    expect(chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? "").join("")).toBe(LOCAL_TEXT);

    const rows = await completionsOf(local.apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workspaceId: local.workspace,
      provider: local.providerSlug,
      credentialId: local.credentialId,
      streamed: true,
      genId: chunks[0]?.id,
      promptTokens: 10,
      completionTokens: 5,
      cost: 0,
      estimatedCost: 0,
    });
  });

  test("a loaded marker from a Worker report prefers the loaded local provider over an equal-tier peer", async () => {
    const { setup, worker, providerSlug, apiKey, workspace } = await localSetup();
    // The peer slug sorts first in its tier, so fill-first alone would pick the peer; its
    // different upstream id keeps the Worker's report from marking it loaded.
    const peerSlug = "local-aaa-peer";
    await registerLocalProvider(setup, {
      slug: peerSlug,
      name: "Local peer",
      api: `http://127.0.0.1:${peer.port}/v1`,
      upstreamModelId: "local-model-peer",
    });
    const credentialId = await registerLocalProvider(setup, {
      slug: providerSlug,
      name: "Ollama on Laptop",
      api: `http://127.0.0.1:${upstream.port}/v1`,
      upstreamModelId: UPSTREAM_MODEL_ID,
    });
    await setup.owner.caller.gateway.routing.setSettings({
      workspace,
      settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first", requestRetry: 0 },
    });

    await reportLoaded(worker);
    const marker = await services.ports.kv.get(
      localAiLoadedKey(workspace, providerSlug, CATALOGUE_SLUG),
    );
    if (!marker) throw new Error("Expected a loaded marker");
    expect(
      await services.ports.kv.get(localAiLoadedKey(workspace, peerSlug, CATALOGUE_SLUG)),
    ).toBeNull();

    peerHits = 0;
    const response = await call(apiKey.key, hello);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletions_NotStreaming_ResponseBody_Type;
    expect(body.provider).toBe(providerSlug);
    expect(peerHits).toBe(0);

    const rows = await completionsOf(apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: providerSlug,
      credentialId,
      cost: 0,
      estimatedCost: 0,
    });
  });

  test("two engine endpoints, one catalogue model: one provider, sibling failover, per-offer markers", async () => {
    const { setup, worker, apiKey, workspace } = await localSetup();
    const downEndpoint = `http://127.0.0.1:${peer.port}/v1`;
    const upEndpoint = `http://127.0.0.1:${upstream.port}/v1`;
    const slug = "radium-local-ai";

    await setup.owner.caller.gateway.providers.import({
      workspace,
      provider: {
        slug,
        name: "Radium Local AI",
        catalogue_provider: slug,
        npm: "radium-local-ai",
        env: ["API_KEY"],
        enabled: true,
      },
      models: [localOfferEntry(downEndpoint)],
    });
    const { id: credentialId } = await setup.owner.caller.gateway.credentials.create({
      workspace,
      provider: slug,
      values: { API_KEY: "local" },
    });
    // The second engine's offer of the same catalogue model merges beside the first.
    await setup.owner.caller.gateway.providers.addModels({
      workspace,
      slug,
      models: [localOfferEntry(upEndpoint)],
    });
    await setup.owner.caller.gateway.routing.setSettings({
      workspace,
      settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "fill-first", requestRetry: 0 },
    });

    const providers = await setup.owner.caller.gateway.providers.list({ workspace });
    expect(providers.filter((provider) => provider.slug === slug)).toHaveLength(1);
    expect(providers.find((provider) => provider.slug === slug)?.models).toHaveLength(2);

    // The picker names the one provider once, and never sees offer endpoints.
    const available = await setup.owner.caller.gateway.models.available({ workspace });
    expect(available).toHaveLength(1);
    expect(available[0]?.providers).toHaveLength(1);
    expect(available[0]?.providers[0]).toMatchObject({ id: slug, model: CATALOGUE_SLUG });
    expect(available[0]?.providers[0]).not.toHaveProperty("endpoint");

    // The loaded report marks only the offer whose endpoint it came from.
    await reportLoaded(worker);
    const upOffer = localOfferEntry(upEndpoint).provider;
    const downOffer = localOfferEntry(downEndpoint).provider;
    expect(
      await services.ports.kv.get(
        localAiLoadedKey(workspace, slug, CATALOGUE_SLUG, localAiOfferKey(upOffer)),
      ),
    ).not.toBeNull();
    expect(
      await services.ports.kv.get(
        localAiLoadedKey(workspace, slug, CATALOGUE_SLUG, localAiOfferKey(downOffer)),
      ),
    ).toBeNull();

    // Whichever sibling fill-first tries first, the dead engine fails over to its sibling
    // under the same provider slug and dummy credential, with one zero-cost usage row.
    peerHits = 0;
    const response = await call(apiKey.key, hello);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ChatCompletions_NotStreaming_ResponseBody_Type;
    expect(body.provider).toBe(slug);
    expect(body.choices[0]?.message.content).toBe(LOCAL_TEXT);

    const rows = await completionsOf(apiKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: slug,
      credentialId,
      cost: 0,
      estimatedCost: 0,
    });
  });

  test("local provider writes refuse unreachable offers", async () => {
    const { setup, workspace } = await localSetup();
    const baseProvider = {
      name: "Radium Local AI",
      catalogue_provider: "radium-local-ai",
      env: ["API_KEY"],
      enabled: true,
    };

    // A second local provider under another slug.
    await expect(
      setup.owner.caller.gateway.providers.import({
        workspace,
        provider: { ...baseProvider, slug: "radium-local-ai-extra", npm: "radium-local-ai" },
        models: [localOfferEntry(`http://127.0.0.1:${upstream.port}/v1`)],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // A local offer with no endpoint of its own.
    const { endpoint: _endpoint, ...withoutEndpoint } = localOfferEntry(
      `http://127.0.0.1:${upstream.port}/v1`,
    ).provider;
    await expect(
      setup.owner.caller.gateway.providers.import({
        workspace,
        provider: { ...baseProvider, slug: "radium-local-ai", npm: "radium-local-ai" },
        models: [
          { ...localOfferEntry(`http://127.0.0.1:${upstream.port}/v1`), provider: withoutEndpoint },
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // An endpoint on an ordinary OpenAI-compatible provider's offer.
    await expect(
      setup.owner.caller.gateway.providers.import({
        workspace,
        provider: {
          ...baseProvider,
          slug: "local-plain",
          npm: "@ai-sdk/openai-compatible",
          api: `http://127.0.0.1:${upstream.port}/v1`,
        },
        models: [localOfferEntry(`http://127.0.0.1:${upstream.port}/v1`)],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
