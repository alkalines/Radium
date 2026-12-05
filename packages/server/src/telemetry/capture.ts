import type { TelemetrySettings } from "contracts/telemetry/settings";
import type {
  TelemetryAttempt,
  TelemetryBlobKind,
  TelemetryBlobMeta,
  TelemetryRequestStatus,
  TelemetryUsage,
} from "contracts/telemetry/telemetry";
import { and, eq } from "drizzle-orm";
import { createCapsule, encodeCapsule, sealWithCapsule, utf8 } from "radium-crypto";

import { e2eeWorkspaceEpochs } from "platform/db/schema/e2ee";
import { workspaces } from "platform/db/schema/workspaces";
import type { SettledGeneration } from "../gateway/completions";
import type { GatewayDeps } from "../gateway/connector";
import type {
  ChatCompletions_NotStreaming_ResponseBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "../gateway/openai/types";
import { boundedMessage } from "../gateway/routing/failures";
import type { RoutingSession } from "../gateway/routing/session";
import { wakeJobRunners } from "platform/jobs/enqueue";
import type { Bus } from "platform/ports/bus";
import { canonicalJson } from "./canonical";
import {
  assembleOutputMessage,
  type DecomposedRequest,
  decomposeRequest,
  messageMeta,
  type OutputMessage,
  StreamOutputAssembler,
  toolMeta,
} from "./decompose";
import { deliverContent } from "./export";
import { TelemetryHasher } from "./hash";
import {
  type CapturedRequest,
  ingestRequest,
  type PreparedBlob,
  type SealedColumns,
} from "./ingest";

/**
 * Capture settings of one completion, derived by the caller from its own authorization: the
 * workspace's settings (recording flags already narrowed for Chatroom turns), the user the request
 * is attributed to, and the bus to wake job runners on.
 */
export type TelemetryContext = { settings: TelemetrySettings; userId: string; bus: Bus };

export type CaptureResult = {
  status: TelemetryRequestStatus;
  /** Bounded upstream error text; sealed with the request, never stored in plaintext. */
  error?: { message: string; status?: number };
  canceled?: boolean;
};

export type StartCaptureOptions = {
  workspaceId: string;
  apiKeyId?: string;
  chat?: { chatId: string; userId: string };
  telemetry: TelemetryContext;
  /** Gateway request id: the idempotency key and the AAD parent of sealed content. */
  requestId: string;
  /** The request JSON as received; zod output would drop unknown fields. */
  rawBody: unknown;
  headers?: Headers;
  session: Promise<RoutingSession | undefined>;
  /** Model slug the client requested. */
  model: string;
  requestedServiceTier?: string;
  stream: boolean;
  startedAt: number;
};

/**
 * Longest the response path waits for content export after the request row is written. A slower
 * destination keeps sending in the background; nothing is replayed if the process stops.
 */
const CONTENT_EXPORT_WAIT_MS = 1_000;

type PreparedInputs = {
  parts: DecomposedRequest;
  hasher: TelemetryHasher;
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
  servedServiceTier?: string;
  estimatedCost?: number;
  reportedCost?: number;
  upstreamInferenceCost?: number;
};

/**
 * Captures one Gateway completion (docs/deprecated/Radium_Gateway/Telemetry.md). The request is
 * canonicalized and fingerprinted at once, without touching the database, while routing runs;
 * attempts, output and usage accumulate in memory; `finish` stores everything in one transaction.
 * Every failure is logged with a fixed message and swallowed: capture never fails or alters the
 * request path.
 */
export class TelemetryCapture {
  private readonly attempts: TelemetryAttempt[] = [];
  private readonly streamOutput = new StreamOutputAssembler();
  private responseOutput:
    | { message?: OutputMessage; id?: string; finishReason?: string }
    | undefined;
  private generation: Generation | undefined;
  private readonly inputs: Promise<PreparedInputs | undefined>;
  private finishing: Promise<void> | undefined;

  constructor(
    private readonly deps: GatewayDeps,
    private readonly options: StartCaptureOptions,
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
    hasher: TelemetryHasher,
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
    const { workspaceId, telemetry } = this.options;
    const record = telemetry.settings.recordInputs;
    const hasher = new TelemetryHasher(this.deps.env.BETTER_AUTH_SECRET, workspaceId);
    const parts = decomposeRequest(this.options.rawBody, this.options.headers);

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

  /** A capsule to the current owner key, or `null` when the workspace has no keys yet. */
  private async openSealing() {
    const { workspaceId, requestId } = this.options;
    const [target] = await this.deps.db
      .select({ epoch: e2eeWorkspaceEpochs.epoch, publicKey: e2eeWorkspaceEpochs.ownerPublicKey })
      .from(workspaces)
      .innerJoin(
        e2eeWorkspaceEpochs,
        and(
          eq(e2eeWorkspaceEpochs.workspaceId, workspaces.id),
          eq(e2eeWorkspaceEpochs.epoch, workspaces.keyEpoch),
        ),
      )
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!target) return null;
    const { capsule, capsuleKey } = await createCapsule({
      recipientPublicKey: target.publicKey,
      aad: {
        table: "telemetry_capsules",
        workspace: workspaceId,
        parent: requestId,
        record: requestId,
        field: "capsule",
      },
    });
    return {
      epoch: target.epoch,
      capsule: encodeCapsule(capsule),
      capsuleId: capsule.capsuleId,
      key: capsuleKey,
    };
  }

  private async finishRequest(result: CaptureResult) {
    const endedAt = Date.now();
    const inputs = await this.inputs;
    if (!inputs) return;
    const { options, deps } = this;
    const { settings } = options.telemetry;

    const outputMessage = this.responseOutput
      ? this.responseOutput.message
      : this.streamOutput.message();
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
    // No owner key means fingerprints only: content is never stored in plaintext.
    const sealing = recording ? await this.openSealing() : null;
    let ingested;
    try {
      const seal = async (
        table: string,
        record: string,
        field: string,
        value: unknown,
      ): Promise<SealedColumns | undefined> =>
        sealing
          ? {
              epoch: sealing.epoch,
              requestId: options.requestId,
              capsule: sealing.capsule,
              envelope: await sealWithCapsule({
                capsuleKey: sealing.key,
                capsuleId: sealing.capsuleId,
                plaintext: utf8(JSON.stringify(value)),
                pad: "content",
                aad: {
                  table,
                  workspace: options.workspaceId,
                  parent: options.requestId,
                  record,
                  field,
                },
              }),
            }
          : undefined;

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
        userId: options.telemetry.userId,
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
        finishReason: this.streamOutput.finishReason ?? this.responseOutput?.finishReason,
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
      ingested = await ingestRequest(deps.db, captured, (blob) =>
        seal("telemetry_blobs", blob.hash, "content", { content: blob.canonical, meta: blob.meta }),
      );
    } finally {
      sealing?.key.fill(0);
    }

    if (ingested.enqueued) await wakeJobRunners(options.telemetry.bus);
    if (!ingested.request || !ingested.contentExport) return;

    const delivery = deliverContent(deps, ingested.request, {
      parts: inputs.parts,
      output: outputMessage,
      error: result.error && {
        message: boundedMessage(result.error.message),
        status: result.error.status,
      },
      attempts: this.attempts,
    }).catch(() => console.error("[telemetry] content export failed"));
    // Destinations must not hold the client's response or stream close for their full timeout.
    const waited = Promise.withResolvers<void>();
    const timer = setTimeout(waited.resolve, CONTENT_EXPORT_WAIT_MS);
    await Promise.race([delivery, waited.promise]);
    clearTimeout(timer);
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
