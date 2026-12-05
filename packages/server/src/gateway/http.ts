import { DEFAULT_TELEMETRY_SETTINGS, type TelemetrySettings } from "contracts/telemetry/settings";
import { eq } from "drizzle-orm";
import { Hono } from "hono";

import { workspaceSettings } from "platform/db/schema/workspaces";
import type { Services } from "../http/services";
import type { Database } from "platform/ports/types";
import { createCompletion } from "./completions";
import { authenticateGatewayKey, bearerToken, type GatewayKeyIdentity } from "./keys";
import type { Models_Response_Type } from "./openai/models";
import { ChatCompletions_RequestBody } from "./openai/types";
import { listRoutableModels } from "./routable";

const INVALID_KEY_MESSAGE = "The Authorization is invalid!";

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
 * Worker key, whose message tells the Worker's operator what happened.
 */
async function authenticate(
  services: Services,
  request: Request,
): Promise<{ ok: true; identity: GatewayKeyIdentity } | { ok: false; response: Response }> {
  const token = bearerToken(request.headers);
  if (!token) {
    return {
      ok: false,
      response: Response.json(
        { error: { message: "The Authorization field is empty!", code: 401 } },
        { status: 401 },
      ),
    };
  }
  const result = await authenticateGatewayKey(services.ports.db, token);
  if (result.ok) return result;
  const message = result.reason === "worker_key_deleted" ? result.message : INVALID_KEY_MESSAGE;
  return { ok: false, response: Response.json({ error: { message, code: 401 } }, { status: 401 }) };
}

/**
 * The OpenAI-compatible Gateway for third-party clients (`/api/openai/v1/*`), authenticated by a
 * Gateway key re-read on every request, so revocation takes effect on the next call.
 *
 * - `POST /chat/completions`: JSON or SSE (`stream: true`), routed over the key's workspace.
 * - `GET /models`: the workspace's routable models (see `listRoutableModels`), each described by
 *   its first routable provider's offer, as Convex's first matching configured provider.
 */
export function gatewayRoutes(services: () => Promise<Services>) {
  const app = new Hono();

  app.post("/api/openai/v1/chat/completions", async (c) => {
    const resolved = await services();
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { message: "The request body must be JSON.", code: 400 } }, 400);
    }
    const parsed = ChatCompletions_RequestBody.safeParse(body);
    if (!parsed.success) return c.json(parsed.error.issues, 400);

    const auth = await authenticate(resolved, c.req.raw);
    if (!auth.ok) return auth.response;
    const { identity } = auth;
    const settings = await captureSettings(resolved.ports.db, identity);

    try {
      return await createCompletion(parsed.data, {
        deps: {
          db: resolved.ports.db,
          kv: resolved.ports.kv,
          secrets: resolved.secrets,
          env: resolved.env,
        },
        workspaceId: identity.workspaceId,
        apiKeyId: identity.apiKeyId,
        headers: c.req.raw.headers,
        signal: c.req.raw.signal,
        rawBody: body,
        // Direct calls are attributed to the workspace owner, as their usage is.
        telemetry: settings && { settings, userId: identity.ownerId, bus: resolved.ports.bus },
      });
    } catch (error) {
      if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
      console.error("[gateway] completion failed", error);
      return c.json({ error: { message: "Internal Gateway error.", code: 500 } }, 500);
    }
  });

  app.get("/api/openai/v1/models", async (c) => {
    const resolved = await services();
    const auth = await authenticate(resolved, c.req.raw);
    if (!auth.ok) return auth.response;

    const routable = await listRoutableModels(resolved.ports.db, auth.identity.workspaceId);
    return c.json(
      routable.map(({ model, providers }): Models_Response_Type => {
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
      }),
    );
  });

  return app;
}
