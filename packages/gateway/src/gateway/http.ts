import type { RoutableModel } from "./routable";
import { DEFAULT_TELEMETRY_SETTINGS, type TelemetrySettings } from "contracts/telemetry/settings";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "zod";

import { workspaceSettings } from "platform/db/schema/workspaces";
import type { GatewayDeps } from "../deps";
import type { Database } from "platform/ports/types";
import { anthropicErrorBody, createAnthropicCompletion } from "./anthropic/translator";
import { createCompletion } from "./completions";
import { createDecisions, createExtraction } from "./decisions/service";
import { Decisions_RequestBody, Extractions_RequestBody } from "./decisions/types";
import { createEmbedding } from "./embeddings";
import { Embeddings_RequestBody } from "./embeddings/types";
import { createInteractionsCompletion, googleErrorBody } from "./interactions/translator";
import { authenticateGatewayKey, bearerToken, type GatewayKeyIdentity } from "./keys";
import { boundedMessage } from "./routing/failures";
import type { Models_Response_Type } from "./openai/models";
import { ChatCompletions_RequestBody } from "./openai/types";
import { Messages_RequestBody } from "./anthropic/types";
import { Interactions_RequestBody } from "./interactions/types";
import { createResponsesCompletion } from "./responses/translator";
import { Responses_RequestBody } from "./responses/types";

const INVALID_KEY_MESSAGE = "The Authorization is invalid!";

/** Error envelope of one surface, as `(message, status) => body`. */
type ErrorBody = (message: string, status: number) => unknown;

const openAIErrorBody: ErrorBody = (message, status) => ({ error: { message, code: status } });
const anthropicErr: ErrorBody = (message, status) => anthropicErrorBody(message, status);
const googleErr: ErrorBody = (message, status) => googleErrorBody(message, status);

/** The workspace's capture settings (one primary-key read), only for keys that capture. */
async function captureSettings(
  db: Database,
  identity: GatewayKeyIdentity,
): Promise<TelemetrySettings | undefined> {
  if (identity.telemetry === "off") return undefined;
  const [row] = await db
    .select({ telemetry: workspaceSettings.telemetry })
    .from(workspaceSettings)
    .where(eq(workspaceSettings.workspaceId, identity.workspaceId))
    .limit(1);
  const settings = row?.telemetry ?? DEFAULT_TELEMETRY_SETTINGS;
  return settings.enabled ? settings : undefined;
}

/**
 * Authenticate the request's Gateway key. Every refusal is the generic 401 except a deleted
 * Worker key, whose message tells the Worker's operator what happened. The Anthropic surface
 * also accepts `x-api-key`, as Anthropic clients send it instead of `Authorization`.
 */
async function authenticate(
  deps: GatewayDeps,
  request: Request,
  options?: { apiKeyHeader?: boolean; errorBody?: ErrorBody },
): Promise<{ ok: true; identity: GatewayKeyIdentity } | { ok: false; response: Response }> {
  const body = options?.errorBody ?? openAIErrorBody;
  const token =
    bearerToken(request.headers) ??
    (options?.apiKeyHeader ? request.headers.get("x-api-key")?.trim() || null : null);
  if (!token) {
    return {
      ok: false,
      response: Response.json(body("The Authorization field is empty!", 401), { status: 401 }),
    };
  }
  const result = await authenticateGatewayKey(deps.store.db, token);
  if (result.ok) return result;
  const message = result.reason === "worker_key_deleted" ? result.message : INVALID_KEY_MESSAGE;
  return { ok: false, response: Response.json(body(message, 401), { status: 401 }) };
}

/** Arguments of one completion route handler after authentication and body validation. */
type CompletionRouteArgs<T> = {
  data: T;
  identity: GatewayKeyIdentity;
  settings: TelemetrySettings | undefined;
  rawBody: unknown;
  headers: Headers;
  signal: AbortSignal;
  deps: GatewayDeps;
};

/**
 * Shared completion route shape: authenticate by Gateway key re-read on every request
 * (revocation effective on the next call), then parse and validate the body — unauthenticated
 * callers get a generic 401 rather than schema details — then hand off to the surface's
 * completion entry point over the key's workspace.
 */
async function completionRoute<T>(
  c: Context,
  deps: GatewayDeps,
  route: {
    schema: z.ZodType<T>;
    errorBody: ErrorBody;
    apiKeyHeader?: boolean;
    /** Accept an OpenRouter-style ordered `models` list without a primary `model`. */
    modelsList?: boolean;
    create: (args: CompletionRouteArgs<T>) => Promise<Response>;
  },
): Promise<Response> {
  const auth = await authenticate(deps, c.req.raw, {
    apiKeyHeader: route.apiKeyHeader,
    errorBody: route.errorBody,
  });
  if (!auth.ok) return auth.response;
  const { identity } = auth;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return Response.json(route.errorBody("The request body must be JSON.", 400), { status: 400 });
  }
  // OpenRouter also accepts an ordered list without a separate primary model.
  // Preserve the original request for capture and validate the entire list below.
  const input =
    route.modelsList &&
    body &&
    typeof body === "object" &&
    !("model" in body) &&
    "models" in body &&
    Array.isArray(body.models)
      ? { ...body, model: body.models[0] }
      : body;
  const parsed = route.schema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const detail = first ? `${first.path.join(".")}: ${first.message}` : "request body is invalid";
    return Response.json(route.errorBody(boundedMessage(`Invalid request body: ${detail}`), 400), {
      status: 400,
    });
  }
  const settings = await captureSettings(deps.store.db, identity);

  try {
    return await route.create({
      data: parsed.data,
      identity,
      settings,
      rawBody: body,
      headers: c.req.raw.headers,
      signal: c.req.raw.signal,
      deps,
    });
  } catch (error) {
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
    console.error("[gateway] completion failed", error);
    return Response.json(route.errorBody("Internal Gateway error.", 500), { status: 500 });
  }
}

/** Direct-call capture context: attributed to the workspace owner, as their usage is. */
function directCapture(args: CompletionRouteArgs<unknown>) {
  return args.settings ? { settings: args.settings, userId: args.identity.ownerId } : undefined;
}

/**
 * The Gateway for third-party clients, authenticated by a Gateway key re-read on every request,
 * so revocation takes effect on the next call. One routing/usage/capture pipeline serves four
 * wire formats:
 *
 * - `POST /api/openai/v1/chat/completions` + `GET /api/openai/v1/models`: OpenAI-compatible.
 * - `POST /api/openai/v1/embeddings`: OpenAI-compatible embeddings (embedding-type models only).
 * - `POST /api/gateway/v1/decisions` + `POST /api/gateway/v1/extractions`: OpenRouter-shaped
 *   alpha decisions/extractions (decisions-type models only).
 * - `POST /api/anthropic/v1/messages` + `GET /api/anthropic/v1/models`: Anthropic Messages
 *   (`x-api-key` or Bearer).
 * - `POST /api/openai/v1/responses`: OpenAI Responses (shares the OpenAI models listing).
 * - `POST /api/google/v1beta/interactions` + `GET /api/google/v1beta/models`: Gemini Interactions.
 * - Unified aliases `POST /api/v1/chat/completions`, `POST /api/v1/responses`,
 *   `POST /api/v1/messages`, `GET /api/v1/models`: the same handlers on one namespace for
 *   provider-redirect ACP agents (models shape negotiated by `anthropic-version`).
 */
export function createGatewayRoutes(resolveDeps: () => Promise<GatewayDeps>) {
  const app = new Hono();

  const chatCompletions = async (c: Context) => {
    const deps = await resolveDeps();
    return completionRoute(c, deps, {
      schema: ChatCompletions_RequestBody,
      errorBody: openAIErrorBody,
      modelsList: true,
      create: async (args) =>
        createCompletion(args.data, {
          deps,
          workspaceId: args.identity.workspaceId,
          apiKeyId: args.identity.apiKeyId,
          headers: args.headers,
          signal: args.signal,
          rawBody: args.rawBody,
          capture: directCapture(args),
        }),
    });
  };

  const embeddings = async (c: Context) => {
    const deps = await resolveDeps();
    return completionRoute(c, deps, {
      schema: Embeddings_RequestBody,
      errorBody: openAIErrorBody,
      create: async (args) =>
        createEmbedding(args.data, {
          deps,
          workspaceId: args.identity.workspaceId,
          apiKeyId: args.identity.apiKeyId,
          headers: args.headers,
          signal: args.signal,
          rawBody: args.rawBody,
          capture: directCapture(args),
        }),
    });
  };

  const decisions = async (c: Context) => {
    const deps = await resolveDeps();
    return completionRoute(c, deps, {
      schema: Decisions_RequestBody,
      errorBody: openAIErrorBody,
      create: async (args) =>
        createDecisions(args.data, {
          deps,
          workspaceId: args.identity.workspaceId,
          apiKeyId: args.identity.apiKeyId,
          headers: args.headers,
          signal: args.signal,
          rawBody: args.rawBody,
          capture: directCapture(args),
        }),
    });
  };

  const extractions = async (c: Context) => {
    const deps = await resolveDeps();
    return completionRoute(c, deps, {
      schema: Extractions_RequestBody,
      errorBody: openAIErrorBody,
      create: async (args) =>
        createExtraction(args.data, {
          deps,
          workspaceId: args.identity.workspaceId,
          apiKeyId: args.identity.apiKeyId,
          headers: args.headers,
          signal: args.signal,
          rawBody: args.rawBody,
          capture: directCapture(args),
        }),
    });
  };

  const anthropicMessages = async (c: Context) => {
    const deps = await resolveDeps();
    return completionRoute(c, deps, {
      schema: Messages_RequestBody,
      errorBody: anthropicErr,
      apiKeyHeader: true,
      modelsList: true,
      create: async (args) =>
        createAnthropicCompletion(args.data, {
          deps,
          workspaceId: args.identity.workspaceId,
          apiKeyId: args.identity.apiKeyId,
          headers: args.headers,
          signal: args.signal,
          rawBody: args.rawBody,
          capture: directCapture(args),
        }),
    });
  };

  const responses = async (c: Context) => {
    const deps = await resolveDeps();
    return completionRoute(c, deps, {
      schema: Responses_RequestBody,
      errorBody: openAIErrorBody,
      modelsList: true,
      create: async (args) =>
        createResponsesCompletion(args.data, {
          deps,
          workspaceId: args.identity.workspaceId,
          apiKeyId: args.identity.apiKeyId,
          headers: args.headers,
          signal: args.signal,
          rawBody: args.rawBody,
          capture: directCapture(args),
        }),
    });
  };

  const interactions = async (c: Context) => {
    const deps = await resolveDeps();
    return completionRoute(c, deps, {
      schema: Interactions_RequestBody,
      errorBody: googleErr,
      modelsList: true,
      create: async (args) =>
        createInteractionsCompletion(args.data, {
          deps,
          workspaceId: args.identity.workspaceId,
          apiKeyId: args.identity.apiKeyId,
          headers: args.headers,
          signal: args.signal,
          rawBody: args.rawBody,
          capture: directCapture(args),
        }),
    });
  };

  const openAiModels = async (c: Context) => {
    const deps = await resolveDeps();
    const auth = await authenticate(deps, c.req.raw);
    if (!auth.ok) return auth.response;

    // Chat listing: embedding-type models are served only through /embeddings.
    const routable = (await deps.store.listRoutableModels(auth.identity.workspaceId)).filter(
      ({ model }) => model.type === "chat",
    );
    const id = c.req.param("id");
    if (id !== undefined) {
      return singleModel(routable, id, openAiModel, openAIErrorBody);
    }
    const { limit, offset = "0" } = c.req.query();
    if (
      !/^\d+$/.test(offset) ||
      !Number.isSafeInteger(Number(offset)) ||
      (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000))
    )
      return Response.json(
        openAIErrorBody("Use a limit of 1–1000 and a non-negative offset.", 400),
        { status: 400 },
      );
    return c.json({
      object: "list",
      data: routable
        .slice(Number(offset), limit === undefined ? undefined : Number(offset) + Number(limit))
        .map(openAiModel),
    });
  };

  const anthropicModels = async (c: Context) => {
    const deps = await resolveDeps();
    const auth = await authenticate(deps, c.req.raw, {
      apiKeyHeader: true,
      errorBody: anthropicErr,
    });
    if (!auth.ok) return auth.response;

    const routable = (await deps.store.listRoutableModels(auth.identity.workspaceId)).filter(
      ({ model }) => model.type === "chat",
    );
    const id = c.req.param("id");
    if (id !== undefined) {
      return singleModel(routable, id, anthropicModel, anthropicErr);
    }
    const { limit: size, after_id: after, before_id: before } = c.req.query();
    const limit = Number(size ?? 20);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      (after !== undefined && before !== undefined)
    ) {
      return c.json(anthropicErrorBody("Use a limit of 1–1000 and at most one cursor.", 400), 400);
    }
    routable.sort((a, b) => b.model.launchDate.getTime() - a.model.launchDate.getTime());
    const cursor = before ?? after;
    const index =
      cursor === undefined ? -1 : routable.findIndex(({ model }) => model.slug === cursor);
    if (cursor !== undefined && index < 0) {
      return c.json(anthropicErrorBody("Unknown model cursor.", 400), 400);
    }
    const start = before === undefined ? index + 1 : Math.max(0, index - limit);
    const end = before === undefined ? start + limit : index;
    const data = routable.slice(start, end).map(anthropicModel);
    return c.json({
      data,
      has_more: before === undefined ? end < routable.length : start > 0,
      first_id: data[0]?.id ?? null,
      last_id: data.at(-1)?.id ?? null,
    });
  };

  const googleModels = async (c: Context) => {
    const deps = await resolveDeps();
    const auth = await authenticate(deps, c.req.raw, { errorBody: googleErr });
    if (!auth.ok) return auth.response;
    const { pageSize, pageToken } = c.req.query();
    const limit = Number(pageSize ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      return c.json(googleErrorBody("pageSize must be between 1 and 1000.", 400), 400);
    }
    const routable = (await deps.store.listRoutableModels(auth.identity.workspaceId)).filter(
      ({ model }) => model.type === "chat",
    );
    const id = c.req.param("id");
    if (id !== undefined) {
      return singleModel(routable, id, googleModel, googleErr);
    }
    const start =
      pageToken === undefined ? 0 : routable.findIndex(({ model }) => model.slug === pageToken) + 1;
    if (pageToken !== undefined && !start) {
      return c.json(googleErrorBody("Invalid pageToken.", 400), 400);
    }
    const page = routable.slice(start, start + limit);
    return c.json({
      models: page.map(googleModel),
      ...(start + limit < routable.length ? { nextPageToken: page.at(-1)?.model.slug } : {}),
    });
  };

  app.post("/api/openai/v1/chat/completions", chatCompletions);
  app.post("/api/v1/chat/completions", chatCompletions);
  app.post("/api/openai/v1/embeddings", embeddings);
  app.post("/api/gateway/v1/decisions", decisions);
  app.post("/api/gateway/v1/extractions", extractions);
  app.post("/api/anthropic/v1/messages", anthropicMessages);
  app.post("/api/v1/messages", anthropicMessages);
  app.post("/api/openai/v1/responses", responses);
  app.post("/api/v1/responses", responses);
  app.post("/api/google/v1beta/interactions", interactions);
  app.get("/api/openai/v1/models/:id{.+}", openAiModels);
  app.get("/api/openai/v1/models", openAiModels);
  app.get("/api/anthropic/v1/models/:id{.+}", anthropicModels);
  app.get("/api/anthropic/v1/models", anthropicModels);
  // Unified listing for provider-redirect agents: Anthropic clients always send
  // `anthropic-version`; OpenAI clients never do.
  const unifiedModels = (c: Context) =>
    c.req.header("anthropic-version") ? anthropicModels(c) : openAiModels(c);
  app.get("/api/v1/models", unifiedModels);
  app.get("/api/v1/models/:id{.+}", unifiedModels);
  app.get("/api/google/v1beta/models/:id{.+}", googleModels);
  app.get("/api/google/v1beta/models", googleModels);

  return app;
}

const openAiModel = ({ model, providers }: RoutableModel): Models_Response_Type => {
  const offer = providers[0]!.offer;
  return {
    id: model.slug,
    canonical_slug: model.slug,
    created: Math.floor(model.createdAt.getTime() / 1000),
    object: "model",
    description: model.description,
    name: model.name,
    hugging_face_id: model.modelWeights?.split("https://huggingface.co/")[1],
    architecture: {
      modality: `${model.architecture.input_modalities.join("+")}->${model.architecture.output_modalities.join("+")}`,
      input_modalities: model.architecture.input_modalities,
      output_modalities: model.architecture.output_modalities,
      tokenizer: model.architecture.tokenizer,
      instruct_type: null,
    },
    default_parameters: {
      frequency_penalty: model.defaultParameters?.frequency_penalty,
      temperature: model.defaultParameters?.temperature,
      top_p: model.defaultParameters?.top_p,
    },
    per_request_limits: { completion_tokens: null, prompt_tokens: null },
    supported_parameters: offer.supported_parameters,
    pricing: {
      prompt: offer.pricing.input,
      completion: offer.pricing.output,
      input_cache_read: offer.pricing.cache_read,
      input_cache_write: offer.pricing.cache_write,
    },
    context_length: offer.context,
    top_provider: {
      context_length: offer.context,
      max_completion_tokens: offer.max_output,
      is_moderated: offer.moderated,
    },
  } as Models_Response_Type;
};
const anthropicModel = ({ model, providers }: RoutableModel) => {
  const offer = providers[0]!.offer;
  return {
    id: model.slug,
    type: "model" as const,
    display_name: model.name,
    created_at: model.createdAt.toISOString(),
    max_input_tokens: offer.context,
    max_tokens: offer.max_output,
    lifecycle: "active",
    capabilities: {
      thinking: { supported: model.reasoning },
      image_input: { supported: model.architecture.input_modalities.includes("image") },
      pdf_input: { supported: model.architecture.input_modalities.includes("pdf") },
      structured_outputs: {
        supported: offer.supported_parameters.some(
          (p) => p === "structured_outputs" || p === "response_format",
        ),
      },
    },
  };
};
const googleModel = ({ model, providers }: RoutableModel) => ({
  name: `models/${model.slug}`,
  baseModelId: model.slug,
  temperature: model.defaultParameters?.temperature,
  topP: model.defaultParameters?.top_p,
  displayName: model.name,
  description: model.description,
  version: model.launchDate.toISOString().slice(0, 10),
  inputTokenLimit: providers[0]!.offer.context,
  outputTokenLimit: providers[0]!.offer.max_output,
  supportedGenerationMethods: ["interactions"],
});

/** Lookup only inside the authenticated chat listing, including for unknown ids. */
function singleModel(
  routable: RoutableModel[],
  id: string,
  build: (row: RoutableModel) => unknown,
  error: ErrorBody,
) {
  const entry = routable.find((row) => row.model.slug === id);
  return entry
    ? Response.json(build(entry))
    : Response.json(error("Model not found.", 404), { status: 404 });
}
