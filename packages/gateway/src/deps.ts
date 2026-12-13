import type { NotificationKind } from "contracts/notifications/contract";
import type { TelemetrySettings } from "contracts/telemetry/settings";
import type { TelemetryAttempt, TelemetryRequestStatus } from "contracts/telemetry/telemetry";

import type { Auth } from "platform/auth/auth";
import type { ServerEnv } from "platform/env";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";
import type { WorkspaceContext } from "platform/workspaces/access";

import type { SettledGeneration } from "./gateway/pipeline";
import type {
  ChatCompletions_NotStreaming_ResponseBody_Type,
  ChatCompletions_Streaming_Chunk_Type,
} from "./gateway/openai/types";
import {
  listRoutableModels,
  resolveRoutableProviders,
  routableModelSlugs,
  type RoutableModel,
  type RoutableProvider,
} from "./gateway/routable";
import type { RoutingSession } from "./gateway/routing/session";
import { recordCompletion, type CompletionRecord } from "./gateway/usage";

/**
 * Process configuration the gateway needs, as plain values. Hash secrets arrive here instead of
 * as the host's `ServerEnv`, so an embedder (tests, a future standalone process) wires its own
 * values without inheriting the server's whole environment schema.
 */
export type GatewayConfig = {
  /** Session-affinity hash derivation secret (the host's `BETTER_AUTH_SECRET` value). */
  authSecret: string;
  /** ChatGPT subscription signing secret (the host's `LWC_SECRET`); absent disables subscription login. */
  subscriptionSecret?: string;
  /** Public site URL (the host's `SITE_URL`): subscription cookie and allowed-origin config. */
  siteUrl: string;
};

/** {@link GatewayConfig} from the platform environment schema (the host wiring). */
export function gatewayConfig(env: ServerEnv): GatewayConfig {
  return {
    authSecret: env.BETTER_AUTH_SECRET,
    subscriptionSecret: env.LWC_SECRET,
    siteUrl: env.SITE_URL,
  };
}

/**
 * The coarse store seam an embedder would vary: the routable set (which providers, credentials
 * and models a workspace can route to) and recording a served completion. Everything else —
 * provider/credential/key CRUD, limit snapshots, catalogue imports — stays direct Drizzle in
 * the shipped adapter; there is no generic repository layer. `db` is the shipped adapter's
 * handle for the remaining Drizzle work inside this package.
 */
export interface GatewayStore {
  db: Database;
  resolveRoutableProviders(workspaceId: string, modelSlug: string): Promise<RoutableProvider[]>;
  listRoutableModels(workspaceId: string): Promise<RoutableModel[]>;
  routableModelSlugs(workspaceId: string, slugs: string[]): Promise<Set<string>>;
  recordCompletion(record: CompletionRecord): Promise<string | null>;
}

/** The shipped {@link GatewayStore}: the Drizzle implementations in `gateway/routable` and `gateway/usage`. */
export function createDrizzleGatewayStore(db: Database): GatewayStore {
  return {
    db,
    resolveRoutableProviders: (workspaceId, modelSlug) =>
      resolveRoutableProviders(db, workspaceId, modelSlug),
    listRoutableModels: (workspaceId) => listRoutableModels(db, workspaceId),
    routableModelSlugs: (workspaceId, slugs) => routableModelSlugs(db, workspaceId, slugs),
    recordCompletion: (record) => recordCompletion(db, record),
  };
}

/** Result of one capture: the request status, plus bounded error text and the canceled flag. */
export type CaptureResult = {
  status: TelemetryRequestStatus;
  /** Bounded upstream error text; the capture sink decides how it is stored. */
  error?: { message: string; status?: number };
  canceled?: boolean;
};

/**
 * Per-request capture settings, derived by the caller from its own authorization check: the
 * workspace's telemetry settings (recording flags already narrowed for Chatroom turns) and
 * the user the request is attributed to. The gateway package defines only this shape; the
 * observability sink interprets it (its bus and database are sink wiring, not per-request).
 */
export type CaptureContext = { settings: TelemetrySettings; userId: string };

/** Inbound wire format of a captured request; absent means Chat Completions. */
export type CaptureProtocol =
  | "chat-completions"
  | "anthropic-messages"
  | "openai-responses"
  | "google-interactions"
  | "openai-embeddings"
  | "decisions"
  | "extractions";

/** Everything a capture sink needs to start capturing one completion. */
export type CaptureStart = {
  /** Inbound wire format; the sink decomposes only Chat Completions bodies. */
  protocol?: CaptureProtocol;
  workspaceId: string;
  apiKeyId?: string;
  chat?: { chatId: string; userId: string };
  capture: CaptureContext;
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
 * One in-flight request capture. The gateway calls these hooks at the same points it called
 * the concrete telemetry capture before extraction; the sink accumulates in memory and stores
 * on {@link GatewayCaptureHandle.finish}. Implementations must never fail the request path.
 */
export interface GatewayCaptureHandle {
  /** Record one routing attempt, in dispatch order. */
  attempt(attempt: TelemetryAttempt): void;
  /** Accumulate a streamed chunk, before the gateway rewrites its id. */
  outputChunk(chunk: ChatCompletions_Streaming_Chunk_Type): void;
  /** Record a complete non-streaming response, before the gateway rewrites its id. */
  outputResponse(response: ChatCompletions_NotStreaming_ResponseBody_Type): void;
  /**
   * Record a complete non-Chat-Completions response payload (Messages/Responses/Interactions),
   * before the gateway rewrites its id. The sink stores it as an opaque payload blob gated by
   * the record-outputs flag, without message-node decomposition.
   */
  outputPayload(payload: unknown): void;
  /** Record usage, timing and costs of the committed generation. */
  recordGeneration(generation: SettledGeneration): void;
  /** Store the request; idempotent and never rejects. */
  finish(result: CaptureResult): Promise<void>;
}

/**
 * Capture sink port, supplied by the observability domain (the host wires its telemetry
 * capture). Absent means no capture, with the same semantics as a workspace that turned
 * recording off: the request path is unchanged.
 */
export type GatewayCapture = (start: CaptureStart) => GatewayCaptureHandle;

/** One notification to create, as limit events need it; the notifications domain owns delivery. */
export type GatewayNotifyInput = {
  userId: string;
  workspaceId?: string | null;
  kind: NotificationKind;
  chatId?: string | null;
  /** Sealed body shown to the recipient; omit for kinds whose content stays sealed by design. */
  body?: string;
  /** Tell the user's open Tabs by job instead of a post-commit announce (in-transaction producers). */
  announceByJob?: boolean;
};

/**
 * Notification port, supplied by the notifications domain (the host wires its best-effort
 * notify). Runs in the caller's transaction (a nested transaction is a savepoint, so a failed
 * alert rolls back only itself). Absent means limit events are recorded without notifying.
 */
export type GatewayNotify = (db: Database, input: GatewayNotifyInput) => Promise<unknown>;

/** Workspace membership/role lookup for the subscription routes; defaults to platform access. */
export type WorkspaceAccess = (
  db: Database,
  args: { workspace: string; userId: string },
) => Promise<WorkspaceContext | null>;

/** Everything the gateway package needs from its host, created once per process. */
export type GatewayDeps = {
  store: GatewayStore;
  kv: Kv;
  secrets: SecretStore;
  /** Better Auth instance, read only by the subscription routes to resolve the browser session. */
  auth?: Auth;
  config: GatewayConfig;
  /** Workspace access seam for the subscription routes; the platform lookup when omitted. */
  workspaceAccess?: WorkspaceAccess;
  /** Telemetry capture sink; absent disables capture. */
  capture?: GatewayCapture;
  /** Limit-event notification sink; absent records events without notifying. */
  notify?: GatewayNotify;
};

/** Build {@link GatewayDeps} over a Drizzle handle, with the shipped store adapter. */
export function createGatewayDeps(
  parts: Omit<GatewayDeps, "store"> & { db: Database },
): GatewayDeps {
  const { db, ...rest } = parts;
  return { ...rest, store: createDrizzleGatewayStore(db) };
}
