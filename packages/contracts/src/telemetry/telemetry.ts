import { z } from "zod";

/*
 * Gateway telemetry vocabulary shared by capture (`packages/server/src/telemetry/`), the owner's
 * reads and the web telemetry screens (docs/deprecated/Radium_Gateway/Telemetry.md).
 */

export const TELEMETRY_SOURCES = ["chatroom", "gateway"] as const;
export const telemetrySourceSchema = z.enum(TELEMETRY_SOURCES);
export type TelemetrySource = z.infer<typeof telemetrySourceSchema>;

export const TELEMETRY_REQUEST_STATUSES = ["ok", "error", "aborted"] as const;
export const telemetryRequestStatusSchema = z.enum(TELEMETRY_REQUEST_STATUSES);
export type TelemetryRequestStatus = z.infer<typeof telemetryRequestStatusSchema>;

/**
 * Content-addressed blob kinds. `message` covers both client-sent messages and model output, so an
 * output echoed back verbatim by the client resolves to the same node.
 */
export const TELEMETRY_BLOB_KINDS = [
  "message",
  "system",
  "tool",
  "toolset",
  "params",
  "headers",
] as const;
export const telemetryBlobKindSchema = z.enum(TELEMETRY_BLOB_KINDS);
export type TelemetryBlobKind = z.infer<typeof telemetryBlobKindSchema>;

/** Non-content facts of a blob; sealed together with its content, never stored in plaintext. */
export const telemetryBlobMetaSchema = z.object({
  role: z.string().optional(),
  /** Tool name for `tool` blobs; tool-call names for assistant messages. */
  names: z.array(z.string()).optional(),
  toolCallId: z.string().optional(),
});
export type TelemetryBlobMeta = z.infer<typeof telemetryBlobMetaSchema>;

/** Token usage of one request; every field is absent when the upstream did not report it. */
export const telemetryUsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  reasoningTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  cacheWrite1hTokens: z.number().optional(),
});
export type TelemetryUsage = z.infer<typeof telemetryUsageSchema>;

/**
 * One provider/credential attempt made by routing for a request, in dispatch order. The upstream
 * error text (`message`) exists only in memory and in the request's sealed error; stored attempts
 * never carry it.
 */
export const telemetryAttemptSchema = z.object({
  provider: z.string(),
  credential: z.string().optional(),
  providerModel: z.string().optional(),
  /** Epoch ms. */
  startedAt: z.number(),
  durationMs: z.number(),
  outcome: z.enum(["ok", "error", "aborted"]),
  status: z.number().optional(),
  errorKind: z.string().optional(),
  message: z.string().optional(),
});
export type TelemetryAttempt = z.infer<typeof telemetryAttemptSchema>;
/** An attempt as stored on the request row. */
export type StoredTelemetryAttempt = Omit<TelemetryAttempt, "message">;

/**
 * How a request's conversation relates to earlier requests in its session.
 * - root: first request of a conversation with no stored prefix and no earlier session request.
 * - continue: extends the output (or input, when no output exists) of `request`.
 * - retry: resends exactly the input of `request` (regenerate).
 * - rewrite: extends the input of `request` but replaces its stored output.
 * - branch: diverges at `depth` from a message that already had a continuation (rollback/edit);
 *   both branches are kept.
 * - compacted: shares no prefix with stored history while the session already has requests.
 */
export const TELEMETRY_LINEAGE_KINDS = [
  "root",
  "continue",
  "retry",
  "rewrite",
  "branch",
  "compacted",
] as const;
export const telemetryLineageSchema = z.object({
  kind: z.enum(TELEMETRY_LINEAGE_KINDS),
  /** Row id of the related request; may outlive it (readers treat a missing row as none). */
  request: z.string().optional(),
  /** Depth (1-based message count) of the shared prefix. */
  depth: z.number().optional(),
});
export type TelemetryLineage = z.infer<typeof telemetryLineageSchema>;

const blobChangeSchema = z.object({ from: z.string().optional(), to: z.string().optional() });

/**
 * Differences from the previous request in the same session (blob row ids); absent fields are
 * unchanged. Ids may outlive their rows once garbage collected.
 */
export const telemetryChangesSchema = z.object({
  previous: z.string(),
  system: blobChangeSchema.optional(),
  toolset: blobChangeSchema.optional(),
  params: blobChangeSchema.optional(),
  model: z.object({ from: z.string(), to: z.string() }).optional(),
});
export type TelemetryChanges = z.infer<typeof telemetryChangesSchema>;

/** Export destination kinds. Both send OTLP/JSON trace payloads. */
export const TELEMETRY_DESTINATION_KINDS = ["otlp", "webhook"] as const;
export const telemetryDestinationKindSchema = z.enum(TELEMETRY_DESTINATION_KINDS);
export type TelemetryDestinationKind = z.infer<typeof telemetryDestinationKindSchema>;

/**
 * Content sealed to the workspace owner key by the capturing request (wire form: base64url bytes).
 * One capsule per request; every sealed object of that request repeats its descriptor, so
 * deduplicated content outlives the request that first stored it. AAD: capsule
 * `{ table: "telemetry_capsules", workspace, parent: requestId, record: requestId, field: "capsule" }`,
 * blob `{ table: "telemetry_blobs", workspace, parent: requestId, record: hash, field: "content" }`
 * over `{ content, meta }`, request error
 * `{ table: "telemetry_requests", workspace, parent: requestId, record: requestId, field: "error" }`
 * over `{ error, attempts: (message | null)[] }`.
 */
export const telemetrySealedSchema = z.object({
  epoch: z.number(),
  requestId: z.string(),
  capsule: z.string(),
  envelope: z.string(),
});
export type TelemetrySealed = z.infer<typeof telemetrySealedSchema>;
