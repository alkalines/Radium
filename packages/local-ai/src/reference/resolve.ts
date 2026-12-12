/*
 * Model-reference parsing and resolution (tasks 1.7/1.8).
 *
 * Resolution downloads NO weights: for Hugging Face references it reads only the hub's model-info
 * JSON (siblings with sizes/digests) and the small `config.json` metadata file. Quantization is
 * selection, not conversion — a variant is exactly the published GGUF file, safetensors repo, or
 * engine tag the owner named, and nothing here (or in any adapter) requantizes in place.
 *
 * Hugging Face auth is machine-local only: a token is read exclusively from `deps.env.HF_TOKEN`
 * (the Worker host environment), never accepted as a parameter, never reported, and never copied
 * into a resolution result — results name the env var (`authRequired: "HF_TOKEN"`), not a value.
 */

import { LocalAiError } from "../errors.js";
import { FILESET_EXTENSIONS, filesetDigestForFiles } from "../store/digest.js";
import type { KvEvidence, LocalAiDeps, ResolvedReference, ResolvedVariant } from "../types.js";

/** Lowercase hex sha256, the only digest shape a variant may carry (HF LFS oid). */
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const MAX_CONFIG_TEXT_LENGTH = 1024 * 1024;
const HF_HOSTS: Record<string, true> = {
  "hf.co": true,
  "huggingface.co": true,
  "www.hf.co": true,
  "www.huggingface.co": true,
};

/** A parsed model reference, before any resolution against its host. */
export interface ParsedReference {
  source: "huggingface" | "engine-tag" | "url" | "custom";
  repo?: string;
  revision?: string;
  file?: string;
  /** Engine-tag quantization/variant hint: the text after the last ":". */
  tag?: string;
}

/** One sibling file as validated from the hub model-info JSON. */
interface HfSibling {
  rfilename: string;
  sizeBytes?: number;
  oid?: string;
}

/** The hub model-info fields resolution actually consumes, each validated by type. */
interface HfModelInfo {
  sha?: string;
  gated: boolean;
  isPrivate: boolean;
  siblings: HfSibling[];
  config?: unknown;
}

/** Evidence lifted from `config.json` (or the model-info `config` fallback), when present. */
interface ConfigEvidence {
  trainedMaxContext?: number;
  architecture?: string;
  kv?: KvEvidence;
  quantMethod?: string;
}

/**
 * Parse a model reference without touching the network.
 *
 * Forms, in precedence order:
 * - local paths (`/…`, `./…`, `../…`, `~…`) → `custom`, `file` is the path as given;
 * - `hf.co/<owner>/<repo>` and `https://huggingface.co/<owner>/<repo>` (also `http://`, `www.`),
 *   with optional `/tree/<revision>[/<file…>]`, `/resolve/<revision>/<file…>`, or
 *   `/blob/<revision>/<file…>` suffixes, an `@<revision>` on the repo segment, or a bare trailing
 *   file path → `huggingface`;
 * - full URLs on other hosts → `url`, `file` is the last path segment;
 * - anything containing a `:` separator (and no HF host) → `engine-tag`, with `tag` after the
 *   last `:` (e.g. `qwen2.5-coder:Q4_K_M`, registry-style `ai/qwen2.5:Q4_K_M`);
 * - bare `<owner>/<repo>` → treated as Hugging Face shorthand, the same shorthand `hf.co/…`
 *   spells out (trailing file segments and `/tree|resolve|blob/<revision>/…` work as above);
 * - a single bare token → `engine-tag` with no tag (e.g. an Ollama-style model name).
 */
export function parseReference(input: string): ParsedReference {
  const trimmed = input.trim();

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("~")
  ) {
    return { source: "custom", file: trimmed };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL | null = null;
    try {
      url = new URL(trimmed);
    } catch {
      url = null;
    }
    if (url !== null && isHfHost(url.hostname)) {
      return parseHfSegments(url.pathname.split("/").filter((segment) => segment.length > 0));
    }
    if (url !== null) {
      const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
      const last = segments[segments.length - 1];
      return last === undefined ? { source: "url" } : { source: "url", file: decodeSegment(last) };
    }
    return { source: "url", file: basenameOf(trimmed) };
  }

  const firstSegment = (trimmed.split("/")[0] ?? "").toLowerCase();
  if (isHfHost(firstSegment)) {
    const segments = trimmed.split("/").filter((segment) => segment.length > 0);
    return parseHfSegments(segments.slice(1));
  }

  const colon = trimmed.lastIndexOf(":");
  if (colon > 0 && colon < trimmed.length - 1) {
    return {
      source: "engine-tag",
      repo: trimmed.slice(0, colon),
      tag: trimmed.slice(colon + 1),
    };
  }

  if (trimmed.includes("/")) {
    return parseHfSegments(trimmed.split("/").filter((segment) => segment.length > 0));
  }

  return { source: "engine-tag", repo: trimmed };
}

/**
 * Resolve a reference to its downloadable candidate variants without downloading weights.
 *
 * - Hugging Face: reads the model-info endpoint (`?blobs=true`) and `config.json` metadata.
 *   A 401/403 resolves to gated `private` with `authRequired: "HF_TOKEN"` and no variants —
 *   unless a machine-local `HF_TOKEN` is present in `deps.env`, in which case the request is
 *   retried once with that bearer token. A 404 resolves to no variants with gated `unknown`
 *   (the repo may not exist, or may not be visible unauthenticated). A network throw, an
 *   unreadable JSON body, or any other non-ok status throws
 *   `LocalAiError("LOCAL_AI_DOWNLOAD_FAILED")`.
 * - Engine tags, URLs, and custom/local references never touch the network: they resolve to a
 *   single variant (id = tag or file basename, format guessed from the file extension) with
 *   gated `unknown`, since nothing about their host was observed.
 *
 * `config.json` evidence is best-effort: a failed, oversized (> 1 MiB of text), or malformed
 * config response falls back to the model-info `config` object, then to no evidence — it never
 * fails a resolution that already listed variants.
 */
export async function resolveReference(
  input: string,
  deps: LocalAiDeps,
): Promise<ResolvedReference> {
  const trimmed = input.trim();
  const parsed = parseReference(trimmed);
  if (parsed.source !== "huggingface") {
    return singleVariantResolution(trimmed, parsed);
  }
  return resolveHuggingFace(trimmed, parsed, deps);
}

/** KV/trained evidence lifted from a base checkpoint's published config. */
export interface BaseModelEvidence {
  trainedMaxContext?: number;
  kv?: KvEvidence;
}

/**
 * Best-effort sizing evidence for a converted checkout (a Hipfire registry file), learned
 * from the upstream checkpoint it was converted from: the checkout repository's hub card
 * declares `base_model`, and that base checkpoint resolves through the ordinary HF
 * resolution above (nested-config, full-attention-layer evidence extraction included).
 * Converted repositories publish no geometry of their own — their `config.json` is a
 * download-count stub — while the base config is the exact evidence the quantizer embedded
 * in the converted file. Every failure (unknown repository, no declared base, unreadable
 * or gated config, offline) returns `null`: evidence is advisory sizing input, never a
 * pull/load gate, and no geometry is ever invented here.
 */
export async function fetchBaseModelEvidence(
  deps: LocalAiDeps,
  repoId: string,
): Promise<BaseModelEvidence | null> {
  try {
    const repo = repoId.trim();
    if (repo === "" || repo.split("/").length !== 2) return null;
    const fetchFn = deps.fetch ?? fetch;
    const token = machineLocalHfToken(deps);
    const response = await fetchHfResponse(
      fetchFn,
      `https://huggingface.co/api/models/${repo}`,
      token,
    );
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const base = declaredBaseModel(body);
    if (base === undefined) return null;
    const resolution = await resolveReference(`hf.co/${base}`, deps);
    if (resolution.trainedMaxContext === undefined && resolution.kv === undefined) return null;
    return {
      ...(resolution.trainedMaxContext === undefined
        ? {}
        : { trainedMaxContext: resolution.trainedMaxContext }),
      ...(resolution.kv === undefined ? {} : { kv: { ...resolution.kv } }),
    };
  } catch {
    return null;
  }
}

/** The `owner/repo` a hub model-info payload declares as its base checkpoint, when it declares one. */
function declaredBaseModel(value: unknown): string | undefined {
  const record = objectRecord(value);
  if (record === null) return undefined;
  const validRepo = (candidate: unknown): string | undefined => {
    if (typeof candidate !== "string") return undefined;
    const trimmed = candidate.trim();
    return /^[^/\s]+\/[^/\s]+$/.test(trimmed) ? trimmed : undefined;
  };
  const card = objectRecord(record.cardData);
  const declared = card?.base_model;
  const fromCard = Array.isArray(declared) ? validRepo(declared[0]) : validRepo(declared);
  if (fromCard !== undefined) return fromCard;
  if (Array.isArray(record.tags)) {
    for (const tag of record.tags) {
      if (typeof tag !== "string" || !tag.startsWith("base_model:")) continue;
      const fromTag = validRepo(tag.slice("base_model:".length));
      if (fromTag !== undefined) return fromTag;
    }
  }
  return undefined;
}

/**
 * Choose the variant to pull from a resolution. Selection only — there is no requantization and
 * no substitution: an explicit `variantId` must match a published variant id exactly, or the
 * result is `null` and the caller refuses naming the missing variant. With no `variantId`, a
 * file named by the reference wins (basename comparison, first match in listing order), then a
 * sole variant; an ambiguous multi-variant resolution without a file returns `null` so the
 * caller surfaces the choice instead of guessing.
 */
export function selectVariant(
  resolution: ResolvedReference,
  variantId?: string,
): ResolvedVariant | null {
  if (variantId !== undefined) {
    return resolution.variants.find((variant) => variant.id === variantId) ?? null;
  }
  if (resolution.file !== undefined) {
    const requested = basenameOf(resolution.file);
    const byFile = resolution.variants.find((variant) => basenameOf(variant.id) === requested);
    if (byFile !== undefined) {
      return byFile;
    }
  }
  if (resolution.variants.length === 1) {
    return resolution.variants[0] ?? null;
  }
  return null;
}

/** Parse the `<owner>/<repo>[/tree|resolve|blob/<revision>[/<file…>]]` tail of an HF reference. */
function parseHfSegments(segments: readonly string[]): ParsedReference {
  const ownerSegment = segments[0];
  const repoSegment = segments[1];
  if (ownerSegment === undefined || repoSegment === undefined) {
    if (segments.length === 0) {
      return { source: "huggingface" };
    }
    return { source: "huggingface", repo: segments.map(decodeSegment).join("/") };
  }

  const owner = decodeSegment(ownerSegment);
  const decodedRepo = decodeSegment(repoSegment);
  const atIndex = decodedRepo.indexOf("@");
  const beforeRevision = atIndex > 0 ? decodedRepo.slice(0, atIndex) : decodedRepo;
  // A Docker-style `:tag` suffix (Docker Model Runner names hub pulls
  // `huggingface.co/<owner>/<repo>:latest`) is not part of a hub repo id — hub ids cannot
  // contain a colon — so it is stripped here. Bare engine-tag references never reach this
  // parser branch and keep their tag semantics.
  const colonIndex = beforeRevision.indexOf(":");
  const repoName = colonIndex > 0 ? beforeRevision.slice(0, colonIndex) : beforeRevision;
  let revision = atIndex > 0 ? decodedRepo.slice(atIndex + 1) : undefined;
  if (revision === "") {
    revision = undefined;
  }

  const rest = segments.slice(2);
  let file: string | undefined;
  const head = rest[0];
  const isRevisionRoute = head === "tree" || head === "resolve" || head === "blob";
  if (isRevisionRoute && rest[1] !== undefined) {
    revision = decodeSegment(rest[1]);
    if (rest.length > 2) {
      file = rest.slice(2).map(decodeSegment).join("/");
    }
  } else if (rest.length > 0) {
    file = rest.map(decodeSegment).join("/");
  }

  return {
    source: "huggingface",
    repo: `${owner}/${repoName}`,
    ...(revision === undefined ? {} : { revision }),
    ...(file === undefined ? {} : { file }),
  };
}

/** The single-variant resolution for engine-tag/url/custom references; no network is touched. */
function singleVariantResolution(reference: string, parsed: ParsedReference): ResolvedReference {
  const nameForId = parsed.file ?? parsed.repo ?? reference;
  const id = parsed.tag ?? basenameOf(nameForId);
  const format = formatFromFileName(parsed.file ?? reference);
  return {
    reference,
    source: parsed.source,
    ...(parsed.repo === undefined ? {} : { repo: parsed.repo }),
    ...(parsed.file === undefined ? {} : { file: parsed.file }),
    ...(format === undefined ? {} : { format }),
    gated: "unknown",
    variants: [{ id: id === "" ? reference : id, ...(format === undefined ? {} : { format }) }],
  };
}

/**
 * Fetch a hub URL once without auth and, only on 401/403 with a machine-local token available,
 * once more with the bearer header. Network throws on either attempt surface as the fixed
 * `LOCAL_AI_DOWNLOAD_FAILED` code; free-text transport errors never travel past this boundary.
 */
async function fetchHfResponse(
  fetchFn: typeof fetch,
  url: string,
  token: string | undefined,
): Promise<Response> {
  let first: Response;
  try {
    first = await fetchFn(url, { headers: { Accept: "application/json" } });
  } catch {
    throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
  }
  if ((first.status === 401 || first.status === 403) && token !== undefined) {
    try {
      return await fetchFn(url, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      });
    } catch {
      throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
    }
  }
  return first;
}

/**
 * The machine-local HF token, when the host environment provides one. This is the ONLY source a
 * token may come from — never a parameter, never a signed command, never a result field.
 */
function machineLocalHfToken(deps: LocalAiDeps): string | undefined {
  const envToken = deps.env?.HF_TOKEN;
  if (typeof envToken !== "string") {
    return undefined;
  }
  if (envToken.trim().length === 0) {
    return undefined;
  }
  return envToken;
}

/** Gated status from validated model-info flags: private wins over gated, gated over public. */
function gatedStatus(info: HfModelInfo): ResolvedReference["gated"] {
  if (info.isPrivate) {
    return "private";
  }
  if (info.gated) {
    return "gated";
  }
  return "public";
}

async function resolveHuggingFace(
  reference: string,
  parsed: ParsedReference,
  deps: LocalAiDeps,
): Promise<ResolvedReference> {
  const fetchFn = deps.fetch ?? fetch;
  const token = machineLocalHfToken(deps);
  const repo = parsed.repo ?? "";
  const requestedRevision = parsed.revision ?? "main";
  const emptyArgs = { reference, repo, requestedRevision, file: parsed.file };

  const apiUrl = `https://huggingface.co/api/models/${repo}/revision/${encodeURIComponent(requestedRevision)}?blobs=true`;
  const response = await fetchHfResponse(fetchFn, apiUrl, token);

  if (response.status === 401 || response.status === 403) {
    return emptyHfResolution({ ...emptyArgs, gated: "private", authRequired: true });
  }
  if (response.status === 404) {
    return emptyHfResolution({ ...emptyArgs, gated: "unknown", authRequired: false });
  }
  if (!response.ok) {
    throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
  }
  const info = parseHfModelInfo(body);
  if (info === null) {
    return emptyHfResolution({ ...emptyArgs, gated: "unknown", authRequired: false });
  }

  const resolvedRevision = info.sha ?? requestedRevision;
  const evidence = await fetchConfigEvidence(fetchFn, repo, resolvedRevision, token, info.config);
  const variants = buildVariants(info.siblings, repo, parsed.file, evidence.quantMethod);
  const gated = gatedStatus(info);
  const format = uniqueVariantFormat(variants);

  return {
    reference,
    source: "huggingface",
    repo,
    revision: resolvedRevision,
    ...(parsed.file === undefined ? {} : { file: parsed.file }),
    ...(format === undefined ? {} : { format }),
    ...(evidence.architecture === undefined ? {} : { architecture: evidence.architecture }),
    gated,
    // Naming the credential a gated/private pull still needs; never any token value.
    ...(gated === "public" ? {} : { authRequired: "HF_TOKEN" }),
    ...(evidence.trainedMaxContext === undefined
      ? {}
      : { trainedMaxContext: evidence.trainedMaxContext }),
    ...(evidence.kv === undefined ? {} : { kv: evidence.kv }),
    variants,
  };
}

/** Inputs for an empty-variant HF resolution (unauthorized, not found, or malformed info). */
interface EmptyHfResolutionArgs {
  reference: string;
  repo: string;
  requestedRevision: string;
  file?: string;
  gated: ResolvedReference["gated"];
  authRequired: boolean;
}

/** A resolution with no variants: the hub said the repo is not presently readable, and why. */
function emptyHfResolution(args: EmptyHfResolutionArgs): ResolvedReference {
  return {
    reference: args.reference,
    source: "huggingface",
    repo: args.repo,
    revision: args.requestedRevision,
    ...(args.file === undefined ? {} : { file: args.file }),
    gated: args.gated,
    ...(args.authRequired ? { authRequired: "HF_TOKEN" } : {}),
    variants: [],
  };
}

/**
 * Read `config.json` metadata, bounded to 1 MiB of text. Every failure mode — transport error,
 * non-ok status (including a still-unauthorized gated repo), oversize body, malformed JSON —
 * degrades to the model-info `config` fallback, then to no evidence.
 */
async function fetchConfigEvidence(
  fetchFn: typeof fetch,
  repo: string,
  revision: string,
  token: string | undefined,
  fallbackConfig: unknown,
): Promise<ConfigEvidence> {
  let parsedConfig: unknown = fallbackConfig;
  try {
    const url = `https://huggingface.co/${repo}/resolve/${encodeURIComponent(revision)}/config.json`;
    const response = await fetchHfResponse(fetchFn, url, token);
    if (response.ok) {
      const text = await response.text();
      if (text.length <= MAX_CONFIG_TEXT_LENGTH) {
        const parsed: unknown = JSON.parse(text);
        parsedConfig = parsed;
      }
    }
  } catch {
    parsedConfig = fallbackConfig;
  }
  return extractConfigEvidence(parsedConfig);
}

/** Validate the model-info JSON field by field; anything unexpected yields `null`, not a cast. */
function parseHfModelInfo(value: unknown): HfModelInfo | null {
  const record = objectRecord(value);
  if (record === null) {
    return null;
  }
  const siblings: HfSibling[] = [];
  if (Array.isArray(record.siblings)) {
    for (const entry of record.siblings) {
      const sibling = parseHfSibling(entry);
      if (sibling !== null) {
        siblings.push(sibling);
      }
    }
  }
  const gatedRaw = record.gated;
  const info: HfModelInfo = {
    gated: gatedRaw === true || gatedRaw === "auto" || gatedRaw === "manual",
    isPrivate: record.private === true,
    siblings,
  };
  if (typeof record.sha === "string" && record.sha.length > 0) {
    info.sha = record.sha;
  }
  if (record.config !== undefined) {
    info.config = record.config;
  }
  return info;
}

/** Validate one sibling entry: a filename, an optional byte size, an optional LFS oid candidate. */
function parseHfSibling(value: unknown): HfSibling | null {
  const record = objectRecord(value);
  if (record === null) {
    return null;
  }
  const rfilename = record.rfilename;
  if (typeof rfilename !== "string" || rfilename.length === 0) {
    return null;
  }
  const lfs = objectRecord(record.lfs);
  let sizeBytes = validByteSize(record.size);
  if (sizeBytes === undefined) {
    sizeBytes = validByteSize(lfs?.size);
  }
  let oid: string | undefined;
  if (typeof record.oid === "string" && record.oid.length > 0) {
    oid = record.oid;
  } else if (typeof lfs?.oid === "string" && lfs.oid.length > 0) {
    oid = lfs.oid;
  }
  return {
    rfilename,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(oid === undefined ? {} : { oid }),
  };
}

/**
 * Lift trained-max context, architecture, KV sizing, and quantization evidence from a config
 * object, validating every field's type. KV evidence exists only when layers, KV heads, and a
 * head dimension are all derivable; the head dimension falls back to
 * `hidden_size / num_attention_heads` when that division is exact, and is otherwise unknown.
 *
 * Multimodal checkpoints nest the decoder settings under `text_config` (or
 * `language_config`) with little at the top level, so evidence is read from that nested
 * record first and the top level only as fallback — a Qwen3.5-family config otherwise
 * yields no trained maximum and no KV evidence at all.
 */
function extractConfigEvidence(value: unknown): ConfigEvidence {
  const record = objectRecord(value);
  if (record === null) {
    return {};
  }
  const nested = objectRecord(record.text_config) ?? objectRecord(record.language_config);
  const source = nested ?? record;

  const trainedMaxContext =
    positiveIntField(source, ["max_position_embeddings", "max_sequence_length", "n_positions"]) ??
    positiveIntField(record, ["max_position_embeddings", "max_sequence_length", "n_positions"]);

  const architecture = architectureField(record) ?? architectureField(source);
  const kv = kvEvidenceField(source) ?? kvEvidenceField(record);

  const quantization =
    objectRecord(record.quantization_config) ?? objectRecord(source.quantization_config);
  const quantMethodRaw = quantization?.quant_method;

  return {
    ...(trainedMaxContext === undefined ? {} : { trainedMaxContext }),
    ...(architecture === undefined ? {} : { architecture }),
    ...(kv === undefined ? {} : { kv }),
    ...(typeof quantMethodRaw === "string" && quantMethodRaw.trim().length > 0
      ? { quantMethod: quantMethodRaw.trim().toLowerCase() }
      : {}),
  };
}

/** Architecture evidence: the first named architecture, falling back to the model type. */
function architectureField(record: Record<string, unknown>): string | undefined {
  if (Array.isArray(record.architectures)) {
    for (const candidate of record.architectures) {
      if (typeof candidate === "string" && candidate.length > 0) {
        return candidate;
      }
    }
  }
  if (typeof record.model_type === "string" && record.model_type.length > 0) {
    return record.model_type;
  }
  return undefined;
}

/**
 * The layers that actually carry a KV cache, when the config declares a hybrid layout:
 * only full-attention layers grow a context-length cache (linear/recurrent layers hold a
 * fixed-size state instead), so `layer_types` counts its `full_attention` entries, and a
 * `full_attention_interval` counts every Nth layer — exactly the layouts hybrid-attention
 * configs (Qwen3.5-family and kin) declare. A layout in any other vocabulary, or one
 * counting no full-attention layer, is not evidence and sizes per physical layer.
 */
function kvLayerCountField(record: Record<string, unknown>, physicalLayers: number): number {
  const layerTypes = record.layer_types;
  if (
    Array.isArray(layerTypes) &&
    layerTypes.length > 0 &&
    layerTypes.every((entry) => entry === "full_attention" || entry === "linear_attention")
  ) {
    const fullCount = layerTypes.filter((entry) => entry === "full_attention").length;
    if (fullCount > 0 && fullCount <= physicalLayers) {
      return fullCount;
    }
  }
  const interval = positiveIntField(record, ["full_attention_interval"]);
  if (interval !== undefined && interval > 1) {
    let fullCount = 0;
    for (let index = 1; index <= physicalLayers; index += 1) {
      if (index % interval === 0) fullCount += 1;
    }
    if (fullCount > 0) return fullCount;
  }
  return physicalLayers;
}

/**
 * KV sizing evidence, present only when layers, KV heads, and head dimension are all derivable.
 * The head dimension falls back to `hidden_size / num_attention_heads` when exact. Looped
 * architectures re-apply their physical layers once per loop with a distinct KV cache per
 * loop (the model's own attention classes register one cache index per loop-applied layer),
 * so the layer count KV sizing uses is KV-carrying layers × loops.
 */
function kvEvidenceField(record: Record<string, unknown>): KvEvidence | undefined {
  const physicalLayers = positiveIntField(record, ["num_hidden_layers", "num_layers"]);
  const layers =
    physicalLayers === undefined
      ? undefined
      : kvLayerCountField(record, physicalLayers) * loopCountField(record);
  const kvHeads = positiveIntField(record, ["num_key_value_heads", "num_attention_heads"]);
  let headDim = positiveIntField(record, ["head_dim"]);
  if (headDim === undefined) {
    const hiddenSize = positiveIntField(record, ["hidden_size"]);
    const attentionHeads = positiveIntField(record, ["num_attention_heads"]);
    if (
      hiddenSize !== undefined &&
      attentionHeads !== undefined &&
      hiddenSize % attentionHeads === 0
    ) {
      headDim = hiddenSize / attentionHeads;
    }
  }
  if (layers === undefined || kvHeads === undefined || headDim === undefined) {
    return undefined;
  }
  return { layers, kvHeads, headDim };
}

/**
 * The loop count a config declares for a looped/recurrent architecture, mirroring the model
 * code's own derivation: `loop_loss_weights` length + 1 when that list is non-empty, else
 * `num_loops`. Only a sane 1–16 count is evidence; anything else (absent, malformed, absurd)
 * sizes per physical layer, exactly as configs without loop evidence always have.
 */
function loopCountField(record: Record<string, unknown>): number {
  const loopLossWeights = record.loop_loss_weights;
  const declared =
    Array.isArray(loopLossWeights) && loopLossWeights.length > 0
      ? loopLossWeights.length + 1
      : positiveIntField(record, ["num_loops"]);
  return declared !== undefined && declared >= 1 && declared <= 16 ? declared : 1;
}

/** Candidate variants from validated siblings: one per GGUF file, one per safetensors repo set. */
function buildVariants(
  siblings: readonly HfSibling[],
  repo: string,
  file: string | undefined,
  quantMethod: string | undefined,
): ResolvedVariant[] {
  const variants: ResolvedVariant[] = [];
  for (const sibling of siblings) {
    if (!sibling.rfilename.toLowerCase().endsWith(".gguf")) {
      continue;
    }
    variants.push({
      id: sibling.rfilename,
      format: "gguf",
      ...(sibling.sizeBytes === undefined ? {} : { sizeBytes: sibling.sizeBytes }),
      ...(sibling.oid !== undefined && DIGEST_PATTERN.test(sibling.oid)
        ? { digest: sibling.oid }
        : {}),
    });
  }

  const safetensors = safetensorsVariant(siblings, repo, quantMethod);
  if (safetensors !== null) {
    variants.push(safetensors);
  }
  if (file === undefined) {
    return variants;
  }

  const requested = basenameOf(file);
  const safetensorsNames = siblings
    .filter((sibling) => {
      const name = sibling.rfilename.toLowerCase();
      return name.endsWith(".safetensors") || name.endsWith(".safetensors.index.json");
    })
    .map((sibling) => sibling.rfilename);
  return variants.filter((variant) => {
    if (basenameOf(variant.id) === requested) {
      return true;
    }
    // The repo variant is selected by naming any shard (or the set's index) it stores.
    return (
      variant.format !== undefined &&
      variant.format.startsWith("safetensors") &&
      safetensorsNames.some((name) => basenameOf(name) === requested)
    );
  });
}

/**
 * The single repository variant for a safetensors set: storage is the shard total plus index-json
 * sizes when present. If any counted file's size is unknown, the total is unknown rather than a
 * partial sum presented as the cost. Format evidence prefers the config's
 * `quantization_config.quant_method` over quantization named in the repo or shard names.
 */
function safetensorsVariant(
  siblings: readonly HfSibling[],
  repo: string,
  quantMethod: string | undefined,
): ResolvedVariant | null {
  const shards = siblings.filter((sibling) =>
    sibling.rfilename.toLowerCase().endsWith(".safetensors"),
  );
  if (shards.length === 0) {
    return null;
  }
  const indexFiles = siblings.filter((sibling) =>
    sibling.rfilename.toLowerCase().endsWith(".safetensors.index.json"),
  );

  let total = 0;
  let complete = true;
  for (const counted of [...shards, ...indexFiles]) {
    if (counted.sizeBytes === undefined) {
      complete = false;
    } else {
      total += counted.sizeBytes;
    }
  }

  const format =
    (quantMethod === undefined ? undefined : quantFormatFromText(quantMethod)) ??
    quantFormatFromText(
      `${repo} ${shards.map((shard) => shard.rfilename).join(" ")}`.toLowerCase(),
    ) ??
    "safetensors";
  const id = basenameOf(repo);
  const digest = safetensorsFilesetDigest(siblings);
  return {
    id: id === "" ? "safetensors-model" : id,
    format,
    ...(complete ? { sizeBytes: total } : {}),
    ...(digest !== undefined ? { digest } : {}),
  };
}

/**
 * The fileset digest a local copy of this repository set carries (the store scanner's formula
 * over the same counted extensions), computable from hub evidence alone — every counted
 * sibling's oid and size must be known and the set flat, or the digest stays unknown rather
 * than naming a partial set. This is what lets a pull recognize identical weights already on
 * the machine under another engine.
 */
function safetensorsFilesetDigest(siblings: readonly HfSibling[]): string | undefined {
  const counted: { name: string; digest: string; sizeBytes: number }[] = [];
  for (const sibling of siblings) {
    const name = sibling.rfilename.toLowerCase();
    const extension = name.slice(name.lastIndexOf("."));
    if (!FILESET_EXTENSIONS.includes(extension)) continue;
    if (sibling.rfilename.includes("/")) return undefined;
    if (
      sibling.oid === undefined ||
      !DIGEST_PATTERN.test(sibling.oid) ||
      sibling.sizeBytes === undefined
    ) {
      return undefined;
    }
    counted.push({
      name: basenameOf(sibling.rfilename),
      digest: sibling.oid,
      sizeBytes: sibling.sizeBytes,
    });
  }
  if (counted.length === 0) return undefined;
  return filesetDigestForFiles(counted);
}

/** Map quantization evidence text to a safetensors format key, when the text names one. */
function quantFormatFromText(lowerText: string): string | undefined {
  if (lowerText.includes("awq")) {
    return "safetensors-awq";
  }
  if (lowerText.includes("gptq")) {
    return "safetensors-gptq";
  }
  if (lowerText.includes("fp8")) {
    return "safetensors-fp8";
  }
  return undefined;
}

/** Guess a format from a file name's extension evidence (`.gguf`, `.safetensors` shards). */
function formatFromFileName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.includes(".gguf")) {
    return "gguf";
  }
  if (lower.includes(".safetensors")) {
    return quantFormatFromText(lower) ?? "safetensors";
  }
  return undefined;
}

/** The one format every listed variant agrees on, or undefined when they disagree or none formats. */
function uniqueVariantFormat(variants: readonly ResolvedVariant[]): string | undefined {
  const formats = new Set<string>();
  for (const variant of variants) {
    if (variant.format !== undefined) {
      formats.add(variant.format);
    }
  }
  if (formats.size !== 1) {
    return undefined;
  }
  for (const format of formats) {
    return format;
  }
  return undefined;
}

/** Narrow an unknown value to a field-addressable record, or null when it is not a plain object. */
function objectRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** The first field, in order, holding a positive integer; every candidate is type-validated. */
function positiveIntField(
  record: Record<string, unknown>,
  names: readonly string[],
): number | undefined {
  for (const name of names) {
    const candidate = record[name];
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return undefined;
}

/** A byte size is a nonnegative integer; anything else stays unknown rather than coerced. */
function validByteSize(value: unknown): number | undefined {
  if (typeof value !== "number") {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

/** URL-decode one path segment, keeping the raw segment when it is not valid encoding. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Whether a hostname is a Hugging Face host (`hf.co` shorthand counts equally). */
function isHfHost(hostname: string): boolean {
  const known = HF_HOSTS[hostname.toLowerCase()];
  return known === true;
}

/** The last non-empty `/`-separated segment of a path, or "" when there is none. */
function basenameOf(path: string): string {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? "";
}
