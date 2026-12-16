import type {
  TelemetryAttempt,
  TelemetryBlobKind,
  TelemetryBlobMeta,
  TelemetryUsage,
} from "contracts/telemetry/telemetry";

import type { SettledGeneration } from "gateway/completions";
import type {
  CaptureResult,
  CaptureStart,
  GatewayCapture,
  GatewayCaptureHandle,
} from "gateway/deps";
import type {
  ChatCompletions_NotStreaming_ResponseBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "gateway/openai/types";
import { boundedMessage } from "gateway/routing/failures";
import type { RoutingSession } from "gateway/routing/session";
import { canonicalJson } from "./canonical";
import {
  allowlistedHeaders,
  assembleOutputMessage,
  type DecomposedRequest,
  decomposeRequest,
  messageMeta,
  type OutputMessage,
  StreamOutputAssembler,
  toolMeta,
} from "./decompose";
import type { CapturedContent } from "./export";
import type { BlobSealer, CapturedRequest, PreparedBlob, SealedColumns } from "./ingest";

/**
 * Workspace fingerprinting for one capture: the shipped implementation is `TelemetryHasher`
 * (HMAC under a key derived from the deployment secret); an embedder may supply its own.
 */
export type CaptureHasher = {
  blob(kind: TelemetryBlobKind, canonical: string): Promise<string>;
  node(parent: string | undefined, message: string): Promise<string>;
};

/**
 * Per-request sealing, opened by the host's {@link CaptureSealerFactory}: seals one value to the
 * workspace owner key at the current epoch. `dispose` zeroes the capsule key and must run once
 * the request is stored. The server adapter is `createCapsuleCaptureSealer` — no owner key
 * means the factory answers `null` and content stays fingerprints only, exactly as before.
 */
export type CaptureSealer = {
  seal(
    table: string,
    record: string,
    field: string,
    value: unknown,
  ): Promise<SealedColumns | undefined>;
  dispose(): void;
};

/** Opens the sealer of one request (`null` without an owner key), or is omitted for fingerprints only. */
export type CaptureSealerFactory = (start: {
  workspaceId: string;
  requestId: string;
}) => Promise<CaptureSealer | null>;

/**
 * Where a finished request is stored. The server adapter is `createServerCaptureSink`: the
 * ingest transaction (write lock, whole-transaction retries, metadata-export enqueue), the
 * job-runner wake, and the bounded content-export wait. `content` is what the capturing
 * request still holds in memory for content destinations; it is never persisted by the core.
 */
export type CaptureSink = (input: {
  captured: CapturedRequest;
  sealBlob: BlobSealer;
  content: CapturedContent;
}) => Promise<void>;

/** Everything {@link createCapture} needs from its host to capture Gateway completions. */
export type CreateCaptureDeps = {
  sink: CaptureSink;
  /** Builds the fingerprint hasher of one workspace. */
  hasher: (workspaceId: string) => CaptureHasher;
  /** Owner-key sealing; absent (or `null` per request) stores fingerprints only. */
  seal?: CaptureSealerFactory;
};

/**
 * The capture factory of the gateway package's capture port: bind the sink, hasher and sealer
 * once per process and start one in-memory capture per request with the result.
 */
export function createCapture(deps: CreateCaptureDeps): GatewayCapture {
  return (start) => new TelemetryCapture(deps, start);
}

type PreparedInputs = {
  parts: DecomposedRequest;
  hasher: CaptureHasher;
  system?: PreparedBlob;
  params: PreparedBlob;
  headers?: PreparedBlob;
  tools: PreparedBlob[];
  toolset?: PreparedBlob;
  messages: PreparedBlob[];
  nodeHashes: string[];
};

type Generation = {
  usage?: TelemetryUsage;
  ttftMs: number;
  generationMs: number;
  providerId?: string;
  finishReason?: string;
  servedServiceTier?: string;
  estimatedCost?: number;
  reportedCost?: number;
  upstreamInferenceCost?: number;
};

/**
 * Captures one Gateway completion (docs/deprecated/Radium_Gateway/Telemetry.md). The request is
 * canonicalized and fingerprinted at once, without touching the database, while routing runs;
 * attempts, output and usage accumulate in memory; `finish` hands the prepared request to the
 * injected sink (the server sink stores it in one transaction). Every failure is logged with a
 * fixed message and swallowed: capture never fails or alters the request path.
 */
export class TelemetryCapture implements GatewayCaptureHandle {
  private readonly attempts: TelemetryAttempt[] = [];
  private readonly streamOutput = new StreamOutputAssembler();
  private responseOutput:
    | { message?: OutputMessage; id?: string; finishReason?: string }
    | undefined;
  private opaqueOutput: { payload: unknown; finishReason?: string } | undefined;
  private generation: Generation | undefined;
  private readonly inputs: Promise<PreparedInputs | undefined>;
  private finishing: Promise<void> | undefined;

  constructor(
    private readonly deps: CreateCaptureDeps,
    private readonly options: CaptureStart,
  ) {
    this.inputs = this.prepareInputs().catch(() => {
      console.error("[telemetry] input capture failed");
      return undefined;
    });
  }

  /** Record one routing attempt, in dispatch order. */
  attempt(attempt: TelemetryAttempt) {
    this.attempts.push(attempt);
  }

  /** Accumulate a streamed chunk. Call before the Gateway rewrites the chunk's id. */
  outputChunk(chunk: ChatCompletions_Streaming_Chunk_Type) {
    try {
      this.streamOutput.push(chunk);
    } catch {
      console.error("[telemetry] output capture failed");
    }
  }

  /** Record a complete non-streaming response. Call before the Gateway rewrites its id. */
  outputResponse(response: ChatCompletions_NotStreaming_ResponseBody_Type) {
    try {
      this.responseOutput = {
        message: assembleOutputMessage(response),
        id: response.id || undefined,
        finishReason: response.choices?.[0]?.finish_reason ?? undefined,
      };
    } catch {
      console.error("[telemetry] output capture failed");
    }
  }

  /**
   * Record a complete Messages/Responses/Interactions response payload, before the Gateway
   * rewrites its id. Stored as one opaque output blob under the record-outputs flag.
   */
  outputPayload(payload: unknown) {
    try {
      const fields =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined;
      const text = (key: string) => {
        const value = fields?.[key];
        return typeof value === "string" ? value : undefined;
      };
      // Snapshot before the caller rewrites ids in place; the stored blob keeps the served ids.
      this.opaqueOutput = {
        payload: structuredClone(payload),
        finishReason: text("finish_reason") ?? text("stop_reason") ?? text("status"),
      };
    } catch {
      console.error("[telemetry] output capture failed");
    }
  }

  /** Record usage, timing and costs of the committed generation. */
  recordGeneration(generation: SettledGeneration) {
    const usage = generation.usageUnavailable ? undefined : generation.usage;
    this.generation = {
      usage: usage && {
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
        totalTokens: usage.prompt_tokens + usage.completion_tokens,
        reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? undefined,
        cacheReadTokens: usage.prompt_tokens_details?.cached_tokens ?? undefined,
        cacheWriteTokens: usage.prompt_tokens_details?.written_cache_tokens ?? undefined,
        cacheWrite1hTokens: usage.prompt_tokens_details?.written_cache_tokens_1h ?? undefined,
      },
      ttftMs: generation.ttft,
      generationMs: generation.genTime,
      providerId: generation.genId,
      finishReason: generation.finishReason,
      servedServiceTier: generation.serviceTier,
      estimatedCost: generation.estimatedCost,
      reportedCost: generation.reportedCost,
      upstreamInferenceCost: generation.upstreamInferenceCost,
    };
  }

  /**
   * Store the request. Idempotent: later calls return the first call's promise. Never rejects.
   * Resolves once the row is committed and content export had its bounded wait.
   */
  finish(result: CaptureResult): Promise<void> {
    this.finishing ??= this.finishRequest(result).catch(() => {
      console.error("[telemetry] request capture failed");
    });
    return this.finishing;
  }

  private async prepare(
    hasher: CaptureHasher,
    kind: TelemetryBlobKind,
    value: unknown,
    record: boolean,
    meta?: TelemetryBlobMeta,
  ): Promise<PreparedBlob> {
    const canonical = canonicalJson(value);
    return {
      hash: await hasher.blob(kind, canonical),
      kind,
      size: Buffer.byteLength(canonical, "utf8"),
      canonical: record ? canonical : undefined,
      meta,
    };
  }

  private async prepareInputs(): Promise<PreparedInputs> {
    const { workspaceId, capture } = this.options;
    const record = capture.settings.recordInputs;
    const hasher = this.deps.hasher(workspaceId);
    // Non-Chat-Completions surfaces keep the raw body as one params blob: attempts, timing,
    // usage and status capture exactly as Chat Completions, with no message decomposition.
    const parts: DecomposedRequest =
      this.options.protocol && this.options.protocol !== "chat-completions"
        ? {
            system: [],
            chain: [],
            tools: [],
            params:
              this.options.rawBody &&
              typeof this.options.rawBody === "object" &&
              !Array.isArray(this.options.rawBody)
                ? { ...(this.options.rawBody as Record<string, unknown>) }
                : { value: this.options.rawBody },
            headers: allowlistedHeaders(this.options.headers),
          }
        : decomposeRequest(this.options.rawBody, this.options.headers);

    const [system, params, headers, tools, messages] = await Promise.all([
      parts.system.length > 0 ? this.prepare(hasher, "system", parts.system, record) : undefined,
      this.prepare(hasher, "params", parts.params, record),
      Object.keys(parts.headers).length > 0
        ? this.prepare(hasher, "headers", parts.headers, record)
        : undefined,
      Promise.all(
        parts.tools.map((tool) => this.prepare(hasher, "tool", tool, record, toolMeta(tool))),
      ),
      Promise.all(
        parts.chain.map((message) =>
          this.prepare(hasher, "message", message, record, messageMeta(message)),
        ),
      ),
    ]);
    // A toolset is only the ordered tool hashes.
    const toolset =
      tools.length > 0
        ? await this.prepare(
            hasher,
            "toolset",
            tools.map((tool) => tool.hash),
            record,
          )
        : undefined;

    const nodeHashes: string[] = [];
    let parent: string | undefined;
    for (const message of messages) {
      parent = await hasher.node(parent, message.hash);
      nodeHashes.push(parent);
    }
    return { parts, hasher, system, params, headers, tools, toolset, messages, nodeHashes };
  }

  private async finishRequest(result: CaptureResult) {
    const endedAt = Date.now();
    const inputs = await this.inputs;
    if (!inputs) return;
    const { options, deps } = this;
    const { settings } = options.capture;

    let outputMessage: unknown;
    if (this.responseOutput) outputMessage = this.responseOutput.message;
    else if (this.opaqueOutput) outputMessage = this.opaqueOutput.payload;
    else outputMessage = this.streamOutput.message();
    const outputBlob = outputMessage
      ? await this.prepare(
          inputs.hasher,
          "message",
          outputMessage,
          settings.recordOutputs,
          messageMeta(outputMessage),
        )
      : undefined;
    const output = outputBlob && {
      blob: outputBlob,
      nodeHash: await inputs.hasher.node(inputs.nodeHashes.at(-1), outputBlob.hash),
    };

    const recording = settings.recordInputs || settings.recordOutputs;
    // No owner key (or no sealer wired) means fingerprints only: content is never stored in
    // plaintext. The sealer is disposed once the sink has stored (or failed to store) the request.
    const sealing =
      recording && deps.seal
        ? await deps.seal({ workspaceId: options.workspaceId, requestId: options.requestId })
        : null;
    try {
      const seal: CaptureSealer["seal"] = async (table, record, field, value) => {
        if (!sealing) return undefined;
        return sealing.seal(table, record, field, value);
      };

      const error = result.error && {
        message: boundedMessage(result.error.message),
        status: result.error.status,
      };
      const sealedError =
        error || this.attempts.some((attempt) => attempt.message !== undefined)
          ? await seal("telemetry_requests", options.requestId, "error", {
              error: error ?? null,
              attempts: this.attempts.map((attempt) => attempt.message ?? null),
            })
          : undefined;
      const session = sessionIdentity(await options.session);
      const finalAttempt = this.attempts.at(-1);

      const captured: CapturedRequest = {
        workspaceId: options.workspaceId,
        requestId: options.requestId,
        source: options.chat ? "chatroom" : "gateway",
        apiKeyId: options.apiKeyId,
        userId: options.capture.userId,
        chatId: options.chat?.chatId,
        session,
        model: options.model,
        provider: finalAttempt?.provider,
        credentialId: finalAttempt?.credential,
        stream: options.stream,
        status: result.status,
        canceled: result.canceled ?? false,
        startedAt: options.startedAt,
        endedAt,
        ttftMs: this.generation?.ttftMs,
        generationMs: this.generation?.generationMs,
        finishReason:
          this.streamOutput.finishReason ??
          this.responseOutput?.finishReason ??
          this.generation?.finishReason ??
          this.opaqueOutput?.finishReason,
        usage: this.generation?.usage,
        requestedServiceTier: options.requestedServiceTier,
        servedServiceTier: this.generation?.servedServiceTier,
        estimatedCost: this.generation?.estimatedCost,
        reportedCost: this.generation?.reportedCost,
        upstreamInferenceCost: this.generation?.upstreamInferenceCost,
        providerGenerationId:
          this.generation?.providerId ?? this.streamOutput.providerId ?? this.responseOutput?.id,
        attempts: this.attempts.map(({ message: _message, ...attempt }) => attempt),
        sealedError,
        system: inputs.system,
        params: inputs.params,
        headers: inputs.headers,
        tools: inputs.tools,
        toolset: inputs.toolset,
        messages: inputs.messages,
        nodeHashes: inputs.nodeHashes,
        output,
        recordsInputs: settings.recordInputs,
        recordsOutputs: settings.recordOutputs,
      };
      await deps.sink({
        captured,
        sealBlob: (blob) =>
          seal("telemetry_blobs", blob.hash, "content", {
            content: blob.canonical,
            meta: blob.meta,
          }),
        content: {
          parts: inputs.parts,
          output: outputMessage,
          error,
          attempts: this.attempts,
        },
      });
    } finally {
      sealing?.dispose();
    }
  }
}

/**
 * Session key and parent of the telemetry session. A message-hash session changes its key once
 * the first reply exists, so the stable first-turn key is used instead.
 */
function sessionIdentity(session: RoutingSession | undefined) {
  if (!session) return undefined;
  const key = session.primary.startsWith("msg:")
    ? (session.fallback ?? session.primary)
    : session.primary;
  return { key, parentKey: session.isSubagent ? session.fallback : undefined };
}
