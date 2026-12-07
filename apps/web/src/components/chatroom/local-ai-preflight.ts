import type {
  LocalAiCapability,
  LocalAiEndpoint,
  LocalAiEngineReport,
  LocalAiModelReport,
  LocalAiOperationReport,
  LocalAiPreflight,
  LocalAiResolution,
  LocalAiSufficiency,
} from "contracts/local-ai/contract";
import { isLoopbackHost, LOCAL_AI_ENGINES, type LocalAiEngine } from "contracts/local-ai/profiles";

import type { RunState } from "../agentic/agent-status";

/**
 * Pure display helpers for the Local AI settings surface: byte/context formatting with labelled
 * unknowns, slug recipes for one-click Gateway registration, report-state to `RunState` mapping
 * (the one mapping at this data boundary, per the interface-design spec), and matching of the
 * Worker's bounded resolution/preflight results back to the command that asked for them.
 */

/** One RunState plus its text label, ready for `AgentStatus`. */
export type LocalAiStatus = { state: RunState; label: string };

const byteUnits = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * Compact byte size for tabular rendering (`10.0 GiB`). Missing or invalid sizes read as
 * "Unknown size" rather than a fabricated number, matching the preflight verdicts' labelled
 * unknowns.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "Unknown size";
  }
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < byteUnits.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${byteUnits[unit]}`;
}

/** Token count for mono description lines (`8,192 tokens`); unknown counts are labelled. */
export function formatContextLength(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens) || tokens < 0) {
    return "unknown context";
  }
  return `${tokens.toLocaleString("en-US")} tokens`;
}

const sufficiencyLabels: Record<LocalAiSufficiency, string> = {
  fits_gpu: "Fits GPU",
  fits_with_offload: "Fits with RAM offload",
  insufficient_memory: "Not enough memory",
  insufficient_disk: "Not enough disk",
  engine_missing: "Engine missing",
  unsupported_format: "Unsupported format",
  unknown: "Unknown hardware",
};

/** Human label for a preflight sufficiency enum. */
export function sufficiencyLabel(sufficiency: LocalAiSufficiency): string {
  return sufficiencyLabels[sufficiency];
}

/**
 * Whether pulling against this verdict needs the explicit "Pull anyway" confirmation. Unknown
 * hardware never blocks a pull (the verdict degrades, it does not refuse); the hard
 * insufficiencies do, until the owner confirms.
 */
export function preflightNeedsPullAnyway(preflight: LocalAiPreflight): boolean {
  return (
    preflight.sufficiency === "insufficient_memory" ||
    preflight.sufficiency === "insufficient_disk" ||
    preflight.sufficiency === "engine_missing" ||
    preflight.sufficiency === "unsupported_format"
  );
}

/** Display names for engine ids, as the Worker reports them. */
export const localAiEngineLabels: Record<LocalAiEngine, string> = {
  "docker-model-runner": "Docker Model Runner",
  "vllm-docker": "vLLM (Docker)",
  ollama: "Ollama",
  hipfire: "Hipfire",
  "custom-image": "Custom image",
};

/** Display name for one engine id. */
export function engineDisplayName(engine: LocalAiEngine): string {
  return localAiEngineLabels[engine];
}

const capabilityLabels: Record<LocalAiCapability, string> = {
  chat: "Chat",
  embeddings: "Embeddings",
  "image-generation": "Image generation",
  ocr: "OCR",
  video: "Video",
};

/** Display label for one declared model capability. */
export function capabilityLabel(capability: LocalAiCapability): string {
  return capabilityLabels[capability];
}

/**
 * Gateway catalogue slug for a locally reported model: a slugification of the engine-reported
 * upstream id (tags and quant suffixes included as tokens, so variants stay distinct models).
 * Deterministic across Workers, which is what lets several Workers' offers load-balance under
 * one catalogue slug; the display name comes separately from the model.
 */
export function slugifyModelId(value: string): string {
  const slug = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 256)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "model";
}

/** Catalogue slug for one upstream model id; `name` is only the fallback when the id is empty. */
export function modelSlugFor(upstreamId: string, name?: string): string {
  return slugifyModelId(upstreamId.trim() ? upstreamId : (name ?? ""));
}

/** Provider slug one Worker+engine registers under: `local-<engine>-<workerId prefix>`. */
export function providerSlugFor(engine: LocalAiEngine, workerId: string): string {
  return slugifyModelId(`local-${engine}-${workerId.slice(0, 8)}`);
}

/**
 * Global author for a registered local model: the upstream id's owner segment (`owner/repo`)
 * when it has one, else the engine's display name under a stable `local-ai` slug.
 */
export function authorForUpstream(
  upstreamId: string,
  engine: LocalAiEngine,
): { name: string; slug: string } {
  const owner = upstreamId.split("/")[0]?.trim() ?? "";
  if (owner && upstreamId.includes("/")) {
    return { name: owner, slug: slugifyModelId(owner) };
  }
  return { name: engineDisplayName(engine), slug: "local-ai" };
}

/** Engine availability as a RunState: available is ready, unavailable is idle (not failed). */
export function engineStatus(available: boolean): LocalAiStatus {
  return available
    ? { state: "succeeded", label: "Available" }
    : { state: "idle", label: "Unavailable" };
}

/** Model lifecycle state as a RunState, mapped once at this boundary. */
export function modelStatus(state: LocalAiModelReport["state"]): LocalAiStatus {
  switch (state) {
    case "loaded":
      return { state: "succeeded", label: "Loaded" };
    case "pulling":
      return { state: "executing", label: "Pulling" };
    case "starting":
      return { state: "executing", label: "Starting" };
    case "stopping":
      return { state: "executing", label: "Stopping" };
    case "removing":
      return { state: "executing", label: "Removing" };
    case "failed":
      return { state: "failed", label: "Failed" };
    case "unloaded":
      return { state: "idle", label: "Unloaded" };
    case "stopped":
      return { state: "idle", label: "Stopped" };
    case "unknown":
      return { state: "idle", label: "Unknown" };
  }
}

/** In-flight operation state as a RunState; pulls keep their own label while running. */
export function operationStatus(operation: LocalAiOperationReport): LocalAiStatus {
  switch (operation.state) {
    case "pending":
      return { state: "queued", label: "Queued" };
    case "running":
      return operation.kind === "pull"
        ? { state: "executing", label: "Pulling" }
        : { state: "executing", label: "Running" };
    case "succeeded":
      return { state: "succeeded", label: "Done" };
    case "failed":
      return { state: "failed", label: "Failed" };
  }
}

/** Whether an endpoint URL points at this machine only; unparseable URLs warn as non-loopback. */
export function endpointIsLoopback(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The endpoint a model can register through: its own reported endpoint, else its engine's shared
 * endpoint. `null` unless it exists, speaks OpenAI-compatible, and carries a URL.
 */
export function registrationEndpoint(model: LocalAiModelReport): LocalAiEndpoint | null {
  const endpoint = model.endpoint;
  if (!endpoint || endpoint.kind !== "openai-compatible" || !endpoint.url) return null;
  return endpoint;
}

/** Whether a model may be offered for one-click registration (chat capability + endpoint). */
export function isRegisterable(model: LocalAiModelReport, engine?: LocalAiEngineReport): boolean {
  if (!model.capabilities.includes("chat")) return false;
  const endpoint = model.endpoint ?? engine?.endpoint;
  return endpoint?.kind === "openai-compatible" && Boolean(endpoint.url);
}

/**
 * The context a registration advertises: the endpoint's effective served context first, then the
 * model's reported effective context, then its trained maximum (never the maximum alone when an
 * effective value is known). `0` when nothing is reported, mirroring models.dev unknowns.
 */
export function effectiveContextFor(
  model: LocalAiModelReport,
  endpoint?: LocalAiEndpoint | null,
): number {
  return endpoint?.contextLength ?? model.contextLength ?? model.trainedMaxContext ?? 0;
}

/**
 * The resolution a dialog's resolve command produced: an exact `clientId` echo wins; otherwise
 * the latest result naming the same reference (older reports may not echo the id).
 */
export function latestResolution(
  resolutions: readonly LocalAiResolution[],
  clientId: string | null,
  reference: string,
): LocalAiResolution | null {
  if (clientId) {
    const byClient = [...resolutions].reverse().find((entry) => entry.clientId === clientId);
    if (byClient) return byClient;
  }
  const trimmed = reference.trim();
  if (!trimmed) return null;
  return [...resolutions].reverse().find((entry) => entry.reference === trimmed) ?? null;
}

/**
 * The preflight verdict for one check: an exact `clientId` echo wins; otherwise the latest
 * verdict for the same reference, variant, and context (a verdict sized for another context
 * never answers for this one).
 */
export function latestPreflight(
  preflights: readonly LocalAiPreflight[],
  sought: {
    clientId: string | null;
    reference: string;
    variantId?: string;
    contextLength?: number;
  },
): LocalAiPreflight | null {
  if (sought.clientId) {
    const byClient = [...preflights].reverse().find((entry) => entry.clientId === sought.clientId);
    if (byClient) return byClient;
  }
  const trimmed = sought.reference.trim();
  if (!trimmed) return null;
  return (
    [...preflights]
      .reverse()
      .find(
        (entry) =>
          entry.reference === trimmed &&
          (sought.variantId === undefined || entry.variantId === sought.variantId) &&
          (sought.contextLength === undefined || entry.contextLength === sought.contextLength),
      ) ?? null
  );
}

/** Every engine id in report order, for selects that must offer unavailable engines too. */
export const localAiEngineIds: LocalAiEngine[] = [...LOCAL_AI_ENGINES];
