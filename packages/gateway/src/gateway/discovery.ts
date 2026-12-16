import { z } from "zod";
import { discoveredModelSchema, type DiscoveredModel } from "contracts/gateway/discovery";
import {
  supportedParameterSchema,
  type ProviderSnapshot,
  type ProviderNpm,
} from "contracts/gateway/provider";
import { classifyModel } from "contracts/gateway/models-dev";
import type { GatewayDeps } from "../deps";
import { providerCredentialRows, readStoredValues } from "./credentials";
import { providerApiUrl } from "./media";

const bases: Partial<Record<ProviderNpm, string>> = {
  "@ai-sdk/openai": "https://api.openai.com/v1",
  "@ai-sdk/openai-compatible": "",
  "@openrouter/ai-sdk-provider": "https://openrouter.ai/api/v1",
  "@ai-sdk/google": "https://generativelanguage.googleapis.com/v1beta",
  "@ai-sdk/anthropic": "https://api.anthropic.com/v1",
};
export const listingAdapters = Object.keys(bases);

/** Select in pool creation order without exposing a credential through a procedure. */
export async function discoveryCredential(
  deps: GatewayDeps,
  workspaceId: string,
  provider: ProviderSnapshot,
) {
  const db = deps.store.db;
  for (const row of await providerCredentialRows(db, workspaceId, provider.slug)) {
    if (!row.enabled) continue;
    const values = await readStoredValues({ db, secrets: deps.secrets }, row);
    const key = provider.env.map((name) => values?.[name]).find(Boolean);
    if (key) return { key, id: row.id };
  }
  return undefined;
}

const text = z.string().max(256).optional().catch(undefined);
const limit = z.number().int().nonnegative().optional().catch(undefined);
const strings = z.array(z.string().max(128)).max(128).optional().catch(undefined);
const price = z
  .string()
  .regex(/^\d+(?:\.\d+)?(?:e-?\d+)?$/i)
  .max(64)
  .optional()
  .catch(undefined);
const native = z.object({
  id: text,
  name: text,
  display_name: text,
  displayName: text,
  owned_by: text,
  lifecycle: text,
  type: text,
  output_modalities: strings,
  input_modalities: strings,
  context_length: limit,
  max_input_tokens: limit,
  max_tokens: limit,
  inputTokenLimit: limit,
  outputTokenLimit: limit,
  supportedGenerationMethods: strings,
  supported_parameters: strings,
  architecture: z
    .object({ input_modalities: strings, output_modalities: strings })
    .optional()
    .catch(undefined),
  pricing: z
    .object({ prompt: price, completion: price, input_cache_read: price, input_cache_write: price })
    .optional()
    .catch(undefined),
  top_provider: z.object({ max_completion_tokens: limit }).optional().catch(undefined),
});
/** Listing page bound, matching the requested page sizes; larger pages fail the listing. */
const pageSchema = z.object({
  data: z.array(native).max(1000).optional(),
  models: z.array(native).max(1000).optional(),
  has_more: z.boolean().optional(),
  last_id: z.string().nullable().optional(),
  nextPageToken: z.string().optional(),
  total_count: z.number().int().optional(),
  error: z.never().optional(),
});

function normalize(item: z.infer<typeof native>, google: boolean): DiscoveredModel {
  const upstreamId = discoveredModelSchema.shape.upstreamId.parse(
    google ? item.name?.replace(/^models\//, "") : item.id,
  );
  const name = google ? item.displayName : (item.display_name ?? item.name);
  const inputs = item.architecture?.input_modalities ?? item.input_modalities,
    outputs = item.architecture?.output_modalities ?? item.output_modalities;
  const embedding = item.supportedGenerationMethods?.some((method) => /embed/i.test(method));
  const type = classifyModel({
    id: upstreamId,
    name: name ?? upstreamId,
    type: embedding ? "embedding" : item.type,
    modalities: { output: outputs },
  });
  const parameters = item.supported_parameters?.flatMap((value) => {
    const parsed = supportedParameterSchema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
  return {
    upstreamId,
    name,
    inputs,
    outputs,
    type,
    parameters,
    author: item.owned_by,
    lifecycle: item.lifecycle,
    context: item.context_length ?? item.inputTokenLimit ?? item.max_input_tokens,
    maxOutput: item.top_provider?.max_completion_tokens ?? item.outputTokenLimit ?? item.max_tokens,
    pricing: nativePricing(item.pricing),
  };
}

/** OpenRouter uses per-token decimal strings. Missing prices are unknown, not free. */
function nativePricing(p: z.infer<typeof native>["pricing"]) {
  return p
    ? {
        input: p.prompt ?? "",
        output: p.completion ?? "",
        cache_read: p.input_cache_read,
        cache_write: p.input_cache_write,
      }
    : undefined;
}

/** Only fixed public messages may cross the discovery boundary. */
export class ListingError extends Error {
  constructor(readonly status?: number) {
    super(
      status ? `Model listing failed (HTTP ${status}).` : "Incomplete or invalid model listing.",
    );
  }
}

type RequestListing = (url: URL, init: RequestInit) => Promise<Response>;
/** Follow native cursors to exhaustion. Never return a prefix, even on cap exhaustion. */
export async function discoverModels(
  provider: ProviderSnapshot,
  key: string,
  request: RequestListing = fetch,
): Promise<DiscoveredModel[] | "unsupported"> {
  const { npm } = provider;
  if (!listingAdapters.includes(npm)) return "unsupported";
  try {
    const base = provider.api || bases[npm];
    if (!base) throw new ListingError();
    // Stored snapshots are re-validated at fetch time, never trusted as written.
    const validated = providerApiUrl(base, npm);
    const url = new URL(`${validated.href.replace(/\/+$/, "")}/models`);
    const google = npm === "@ai-sdk/google",
      anthropic = npm === "@ai-sdk/anthropic",
      router = npm === "@openrouter/ai-sdk-provider";
    const headers = new Headers();
    if (google) {
      headers.set("x-goog-api-key", key);
      url.searchParams.set("pageSize", "1000");
    } else if (anthropic) {
      headers.set("x-api-key", key);
      headers.set("anthropic-version", "2023-06-01");
      url.searchParams.set("limit", "1000");
    } else headers.set("Authorization", `Bearer ${key}`);
    if (router) {
      url.searchParams.set("limit", "500");
      url.searchParams.set("output_modalities", "all");
    }
    return await readPages(
      url,
      { headers, signal: AbortSignal.timeout(30000), redirect: "error" },
      request,
      { google, anthropic, router },
      key,
    );
  } catch (error) {
    if (error instanceof ListingError) throw error;
    throw new ListingError();
  }
}

// Check values, not field names: local endpoints may accept short placeholder keys.
function containsCredential(value: unknown, key: string): boolean {
  if (typeof value === "string") return value === key || (key.length >= 6 && value.includes(key));
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((field: unknown) => containsCredential(field, key));
}

async function readPages(
  url: URL,
  init: RequestInit,
  request: RequestListing,
  adapter: { google: boolean; anthropic: boolean; router: boolean },
  key: string,
) {
  const result = new Map<string, DiscoveredModel>();
  const cursors = new Set<string>();
  for (let i = 0; i < 50; i++) {
    if (adapter.router) url.searchParams.set("offset", String(result.size));
    const response = await request(new URL(url), init);
    if (response.status !== 200) throw new ListingError(response.status);
    const body = await readListingBody(response);
    const page = pageSchema.parse(JSON.parse(body));
    const rows = adapter.google ? page.models : page.data;
    if (!rows || result.size + rows.length > 25000 || (i > 0 && !rows.length && !adapter.router))
      throw new ListingError();
    for (const row of rows) {
      const model = normalize(row, adapter.google);
      if (result.has(model.upstreamId) || containsCredential(model, key)) throw new ListingError();
      result.set(model.upstreamId, model);
    }
    const cursor = nextCursor(adapter, page, rows.length, result.size);
    if (!cursor) return [...result.values()];
    if (!rows.length || cursors.has(cursor.value)) throw new ListingError();
    cursors.add(cursor.value);
    url.searchParams.set(cursor.name, cursor.value);
  }
  throw new ListingError();
}

/** Read a listing page with a running byte cap, so an oversized page is refused while
 *  streaming instead of after the whole body has been buffered in memory. */
async function readListingBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new ListingError();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.length;
    if (totalBytes > 4_000_000) throw new ListingError();
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
function nextCursor(
  adapter: { google: boolean; anthropic: boolean; router: boolean },
  page: z.infer<typeof pageSchema>,
  count: number,
  total: number,
) {
  if (adapter.anthropic && page.has_more === undefined) throw new ListingError();
  if (adapter.google && page.nextPageToken) return { name: "pageToken", value: page.nextPageToken };
  if (adapter.router && (page.total_count !== undefined ? total < page.total_count : count === 500))
    return { name: "offset", value: String(total) };
  if (page.has_more) {
    if (!adapter.anthropic || !page.last_id) throw new ListingError();
    return { name: "after_id", value: page.last_id };
  }
  if (page.total_count !== undefined && page.total_count !== total) throw new ListingError();
  return undefined;
}
