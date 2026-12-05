import { z } from "zod";

import {
  type TelemetryBlobMeta,
  type TelemetryLineage,
  telemetryAttemptSchema,
  telemetryBlobKindSchema,
  telemetryLineageSchema,
  telemetryRequestStatusSchema,
  telemetrySealedSchema,
  telemetrySourceSchema,
  telemetryUsageSchema,
} from "./telemetry";

/*
 * Wire shapes of the owner's telemetry reads (`telemetry.*` in packages/server) and the pure
 * helpers the web telemetry screens share (docs/deprecated/Radium_Gateway/Telemetry.md). Content and blob
 * metadata cross the wire sealed to the owner key; the browser opens them (`lib/crypto/telemetry`).
 */

/** Rows per page of request and session lists. */
export const MAX_TELEMETRY_PAGE_SIZE = 50;
/** Messages per page of a request's conversation. */
export const MAX_TELEMETRY_MESSAGE_PAGE = 50;
/** Requests in a session timeline window. */
export const MAX_TELEMETRY_SESSION_WINDOW = 500;

/** Keyset position of a list: the last row of the previous page. */
export const telemetryCursorSchema = z.object({
  /** Epoch ms. */
  startedAt: z.number(),
  id: z.string(),
});
export type TelemetryCursor = z.infer<typeof telemetryCursorSchema>;

/** A blob as the server returns it: shape facts in plaintext, content and meta sealed. */
export const telemetryBlobSchema = z.object({
  id: z.string(),
  hash: z.string(),
  kind: telemetryBlobKindSchema,
  /** UTF-8 bytes of the canonical JSON, even when the content was not recorded. */
  size: z.number(),
  /** Absent when only the fingerprint was captured. */
  sealed: telemetrySealedSchema.optional(),
  /** True when only the fingerprint was captured. */
  redacted: z.boolean(),
});

export type TelemetryBlobView = z.infer<typeof telemetryBlobSchema>;

/** A blob, after the browser opened its sealed part: canonical JSON text plus its metadata. */
export type TelemetryBlob = TelemetryBlobView & {
  content?: string;
  meta?: TelemetryBlobMeta;
};

export const telemetryNodeSchema = z.object({
  id: z.string(),
  depth: z.number(),
  origin: z.enum(["input", "output"]),
  message: telemetryBlobSchema,
});

export const telemetryChangedFieldSchema = z.enum(["system", "toolset", "params", "model"]);
export type TelemetryChangedField = z.infer<typeof telemetryChangedFieldSchema>;

/** Row fields shared by lists, session timelines and the request header. */
export const telemetryRequestRowSchema = z.object({
  id: z.string(),
  /** Epoch ms. */
  startedAt: z.number(),
  endedAt: z.number(),
  durationMs: z.number(),
  ttftMs: z.number().optional(),
  model: z.string(),
  provider: z.string().optional(),
  source: telemetrySourceSchema,
  status: telemetryRequestStatusSchema,
  stream: z.boolean(),
  finishReason: z.string().optional(),
  usage: telemetryUsageSchema.optional(),
  requestedServiceTier: z.string().optional(),
  servedServiceTier: z.string().optional(),
  estimatedCost: z.number().optional(),
  reportedCost: z.number().optional(),
  upstreamInferenceCost: z.number().optional(),
  /** `reportedCost ?? estimatedCost`. */
  cost: z.number().optional(),
  chatId: z.string().optional(),
  sessionId: z.string().optional(),
  sessionKey: z.string().optional(),
  lineage: telemetryLineageSchema,
  changedFields: z.array(telemetryChangedFieldSchema),
  /** Message depth of the last client message; 0 when the request had none. */
  inputDepth: z.number(),
  attemptCount: z.number(),
  recordsInputs: z.boolean(),
  recordsOutputs: z.boolean(),
});
export type TelemetryRequestRow = z.infer<typeof telemetryRequestRowSchema>;

/** A stored attempt: the upstream message exists only in the sealed error. */
export const telemetryStoredAttemptSchema = telemetryAttemptSchema.omit({ message: true });

export const telemetryRequestDetailSchema = telemetryRequestRowSchema.extend({
  workspace: z.string(),
  /** Gateway request id; the AAD parent of every sealed object of this request. */
  requestId: z.string(),
  canceled: z.boolean(),
  generationMs: z.number().optional(),
  providerGenerationId: z.string().optional(),
  attempts: z.array(telemetryStoredAttemptSchema),
  /** `{ error, attempts }` sealed to the owner key; absent when the request did not fail. */
  sealedError: telemetrySealedSchema.optional(),
});

export const telemetryChangeSchema = z.object({
  from: telemetryBlobSchema.nullable(),
  to: telemetryBlobSchema.nullable(),
});

export const telemetryToolChangeSchema = z.object({
  from: z.array(telemetryBlobSchema),
  to: z.array(telemetryBlobSchema),
});

export const telemetryBranchLaneSchema = z.object({
  /** The first request of the lane. */
  id: z.string(),
  kind: telemetryLineageSchema.shape.kind,
  /** Lane holding the request this lane forked from; null for roots and truncated parents. */
  parentLane: z.string().nullable(),
  forkRequest: z.string().nullable(),
  forkDepth: z.number(),
  /** Chronological request ids in this lane. */
  requests: z.array(z.string()),
});

export const telemetrySessionRowSchema = z.object({
  id: z.string(),
  key: z.string(),
  parentKey: z.string().optional(),
  chatId: z.string().optional(),
  /** Epoch ms. */
  startedAt: z.number(),
  /** Epoch ms. */
  lastRequestAt: z.number(),
  requestCount: z.number(),
  requestCountCapped: z.boolean(),
});

export const telemetrySummarySchema = z.object({
  requests: z.number(),
  errors: z.number(),
  aborted: z.number(),
  errorRate: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  durationP50: z.number().optional(),
  durationP95: z.number().optional(),
  ttftP50: z.number().optional(),
  ttftP95: z.number().optional(),
  topModels: z.array(
    z.object({ model: z.string(), requests: z.number(), totalTokens: z.number() }),
  ),
});

/** Parsed blob content, or `undefined` when the content is absent or not opened. */
export function blobValue(blob: { content?: string } | null | undefined): unknown {
  return blob?.content === undefined ? undefined : JSON.parse(blob.content);
}

/** A tool in a toolset, identified by function name and content hash. */
export type ToolRef = { name: string; hash: string };

export type ToolDiff = {
  added: ToolRef[];
  removed: ToolRef[];
  /** Same name, different definition. */
  changed: { name: string; fromHash: string; toHash: string }[];
  /** Tools present in both sets that appear in a different relative order. */
  reordered: boolean;
};

/** Compare two toolsets by tool name; definitions are compared by hash. */
export function diffTools(from: ToolRef[], to: ToolRef[]): ToolDiff {
  const fromByName = new Map(from.map((tool) => [tool.name, tool]));
  const toByName = new Map(to.map((tool) => [tool.name, tool]));

  const added = to.filter((tool) => !fromByName.has(tool.name));
  const removed = from.filter((tool) => !toByName.has(tool.name));
  const changed: ToolDiff["changed"] = [];
  for (const tool of to) {
    const before = fromByName.get(tool.name);
    if (before && before.hash !== tool.hash) {
      changed.push({ name: tool.name, fromHash: before.hash, toHash: tool.hash });
    }
  }

  const sharedInFrom = from.filter((tool) => toByName.has(tool.name)).map((tool) => tool.name);
  const sharedInTo = to.filter((tool) => fromByName.has(tool.name)).map((tool) => tool.name);
  const reordered = sharedInFrom.some((name, index) => name !== sharedInTo[index]);

  return { added, removed, changed, reordered };
}

/** What a request needs from its lineage parent to know how much of its chain was already stored. */
export type LineageParent = {
  /** Depth of the parent's last client message; 0 when it had none. */
  inputDepth: number;
  hasOutput: boolean;
};

/**
 * Depth of the conversation prefix a request shared with earlier history; messages deeper than
 * this are new in the request. Prefers the depth recorded at capture and falls back to deriving
 * it from the lineage parent.
 */
export function sharedPrefixDepth(lineage: TelemetryLineage, parent: LineageParent | null): number {
  if (lineage.depth !== undefined) return lineage.depth;
  if (!parent) return 0;
  switch (lineage.kind) {
    case "retry":
    case "rewrite":
      return parent.inputDepth;
    case "continue":
      return parent.hasOutput ? parent.inputDepth + 1 : parent.inputDepth;
    default:
      return 0;
  }
}

type LaneInput<Id extends string> = {
  id: Id;
  lineage: { kind: TelemetryLineage["kind"]; request?: Id; depth?: number };
  /** Depth the request shares with history; see {@link sharedPrefixDepth}. */
  forkDepth: number;
};

export type BranchLane<Id extends string> = {
  /** The first request of the lane. */
  id: Id;
  kind: TelemetryLineage["kind"];
  /** Lane holding the request this lane forked from; null for roots and truncated parents. */
  parentLane: Id | null;
  forkRequest: Id | null;
  forkDepth: number;
  /** Chronological request IDs in this lane. */
  requests: Id[];
};

/**
 * Group chronologically ordered requests into lanes. A request extends its parent's lane only
 * when it is a plain `continue` of that lane's latest request; retries, rewrites, branches, and
 * a second continuation of the same parent open a new lane, so every alternate branch of a
 * rolled-back conversation stays visible beside the original.
 */
export function buildBranchLanes<Id extends string>(requests: LaneInput<Id>[]): BranchLane<Id>[] {
  const lanes: BranchLane<Id>[] = [];
  const laneOf = new Map<Id, BranchLane<Id>>();

  for (const request of requests) {
    const parentId = request.lineage.request;
    const parentLane = parentId ? laneOf.get(parentId) : undefined;
    const tail = parentLane?.requests[parentLane.requests.length - 1];

    if (request.lineage.kind === "continue" && parentLane && tail === parentId) {
      parentLane.requests.push(request.id);
      laneOf.set(request.id, parentLane);
      continue;
    }

    const lane: BranchLane<Id> = {
      id: request.id,
      kind: request.lineage.kind,
      parentLane: parentLane?.id ?? null,
      forkRequest: parentId ?? null,
      forkDepth: request.forkDepth,
      requests: [request.id],
    };
    lanes.push(lane);
    laneOf.set(request.id, lane);
  }
  return lanes;
}
