import type { Experimental_ExtractionModelV4, LanguageModelV4 } from "@ai-sdk/provider";
import type { AcpBackend, AcpProfile } from "contracts/acp/contract";
import type { CompletionUsage } from "contracts/gateway/usage";
import type { ConnectorRequest, ConnectorResult, Operation } from "contracts/gateway/playground";
import type { NotificationKind } from "contracts/notifications/contract";
import type { TelemetrySettings } from "contracts/telemetry/settings";
import type {
  ChatWorkerGrant,
  ChatWorkerSelection,
  ChatWorkerSelectionInput,
} from "contracts/worker/chat-tools";
import type { WorkerIdentity } from "contracts/worker/auth";

import type { Auth } from "../auth/auth";
import type { ChatRow } from "../db/schema/chats";
import type { ServerEnv } from "../env";
import { clientAddress } from "../http/client-address";
import type { Blobs } from "../ports/blobs";
import type { Bus } from "../ports/bus";
import type { Kv } from "../ports/kv";
import type { Database } from "../ports/types";
import type { SecretStore } from "../secrets/store";

/**
 * Verified Worker access-token claims: selectors only, re-checked against current rows on
 * every machine call by the workers domain. The platform defines the shape; the workers
 * package's issuer implements {@link WorkerTokenVerifier} — platform never imports it.
 */
export type WorkerTokenClaims = WorkerIdentity & { expiresAt: number };

/** Verifies a Worker access token; `null` for anything invalid. Implemented by the workers domain. */
export interface WorkerTokenVerifier {
  verify(token: string): Promise<WorkerTokenClaims | null>;
}

/**
 * The full Worker token issuer surface machine procedures use (origin for setup codes, issuing
 * after admission, verifying on calls). Implemented by the workers domain's issuer and injected
 * by the host; the platform defines only the interface.
 */
export interface WorkerIssuerPort extends WorkerTokenVerifier {
  /** The server origin Workers talk to: proof audience and setup code `serverUrl`. */
  origin: string;
  /** Signs an access token for an admitted identity. */
  issue(identity: WorkerIdentity): Promise<{ token: string; expiresAt: number }>;
}

/**
 * Which of `slugs` a workspace can route right now. Owned by the gateway domain (its catalogue
 * decides routability) and injected by the host composition root; workspaces settings use it
 * to read a stored default/title model as unset once it stops being routable.
 */
export type RoutableModels = (
  db: Database,
  workspaceId: string,
  slugs: string[],
) => Promise<Set<string>>;

/** Gateway operations for a verified owner or authorized chat turn. Never accept scope from tool arguments. */
export interface ConnectorPort {
  list(workspaceId: string): Promise<{ operation: Operation; models: string[] }[]>;
  run(
    request: ConnectorRequest,
    scope: {
      workspaceId: string;
      chat?: { chatId: string; userId: string };
      capture?: { userId: string; settings: TelemetrySettings };
      signal?: AbortSignal;
    },
  ): Promise<ConnectorResult>;
}

/**
 * One routable model as an agent environment serves it: slug and display name, plus the first
 * provider's context/output limits when offered. Owned by the gateway domain (its catalogue
 * decides the routable set) and injected by the host composition root; the agent-runtime package
 * reads it through this port instead of importing the gateway routable list.
 */
export type RoutableModelSummary = {
  slug: string;
  name: string;
  context?: number;
  output?: number;
};

/** Every model a workspace can route right now, as {@link RoutableModelSummary} rows. */
export type RoutableModelList = (
  db: Database,
  workspaceId: string,
) => Promise<RoutableModelSummary[]>;

/**
 * Whether `userId` may read chat `chatId`, by the chatroom domain's visibility rule (personal
 * chats private even from owners). Injected by the host; E2EE directory lookups for a chat
 * epoch fail closed when no reader is wired.
 */
export type ChatReader = (db: Database, chatId: string, userId: string) => Promise<boolean>;

/**
 * Validates the `workers` entries of a roster being stored, in the caller's transaction.
 * Owned by the workers domain (Worker key rows and pairings); injected by the host so the
 * platform E2EE policy never imports workers.
 */
export type AdmitRosterWorkers = (
  tx: Database,
  workspaceId: string,
  entries: unknown[],
) => Promise<void>;

/**
 * One notification to create, in the caller's transaction. Owned by the notifications domain;
 * the platform defines only this shape so domain producers (gateway limit events) can notify
 * without importing the notifications domain.
 */
export type NotificationPortInput = {
  userId: string;
  workspaceId?: string | null;
  kind: NotificationKind;
  chatId?: string | null;
  body?: string;
  announceByJob?: boolean;
};

/**
 * Best-effort notification creation; implemented by the notifications domain and injected by
 * the host. Runs in the producer's transaction (a nested transaction is a savepoint, so a
 * failed alert rolls back only itself).
 */
export type NotificationPort = (db: Database, input: NotificationPortInput) => Promise<unknown>;

/**
 * Tells a workspace's Workers that its roster or key epoch changed, after commit. Owned by
 * the workers domain (its downlink); injected by the host.
 */
export type NotifyWorkspaceWorkers = (db: Database, kv: Kv, workspaceId: string) => Promise<void>;

/** Provider pin, tier, mode and reasoning chosen for one internal completion (Chatroom model picker). */
export type CompletionModelSelection = {
  provider?: string;
  serviceTier?: string;
  inferenceMode?: string;
  reasoningEffort?: string;
  reasoningBudget?: number;
};

/** One settled generation's facts a Chatroom turn records; the gateway settles more, turns keep these. */
export type CompletionGeneration = {
  usage: CompletionUsage;
  genTime: number;
  serviceTier?: string;
  reportedCost?: number;
  upstreamInferenceCost?: number;
  estimatedCost?: number;
  costSource?: "reported" | "estimated";
  provider?: string;
  model?: string;
};

/** Who an internal completion runs for, as the caller's authorization check derived it. */
export type CompletionModelContext = {
  workspaceId: string;
  chat?: { chatId: string; userId: string };
  capture?: { settings: TelemetrySettings; userId: string };
  onGeneration?: (generation: CompletionGeneration) => void;
};

/**
 * Trusted in-process model creation over the gateway pipeline, owned by the gateway domain and
 * injected by the host so the chatroom package never builds gateway deps itself (Chatroom turns
 * and title generation are the callers).
 */
export type CompletionPort = (
  context: CompletionModelContext,
  modelId: string,
  selection: CompletionModelSelection,
) => LanguageModelV4;

/** Who an internal extraction runs for, as the caller's authorization check derived it. */
export type ExtractionModelContext = {
  workspaceId: string;
  chat?: { chatId: string; userId: string };
  capture?: { settings: TelemetrySettings; userId: string };
};

/**
 * Trusted in-process extraction-model creation over the gateway pipeline, owned by the gateway
 * domain and injected by the host so the chatroom package never builds gateway deps itself
 * (Chatroom title extraction is the caller).
 */
export type DecisionsExtractionPort = (
  context: ExtractionModelContext,
  modelId: string,
) => Experimental_ExtractionModelV4;

/** The Worker-selection columns of a chat row, as written together (chatroom edits them in place). */
export type StoredWorkerSelection = Pick<
  ChatRow,
  "workerId" | "workerDirectory" | "workerTools" | "workerExecutionTarget" | "workerGrant"
>;

/**
 * A chat's Worker selection policy, owned by the workers domain (active Worker, directory
 * derivation, standing-grant checks) and injected by the host so the chatroom package never
 * imports workers. The authority check, serialization and grant attachment are the same rules
 * the workers domain applies to its own machine calls.
 */
export type WorkerSelectionPort = {
  /** No selection. */
  none: StoredWorkerSelection;
  /** A chat's stored selection as served, or `null` when it has none. */
  selectionOf(chat: StoredWorkerSelection): ChatWorkerSelection | null;
  /** Only the workspace owner configures a chat's Worker; throws otherwise. */
  requireConfigurationAuthority(workspace: { ownerId: string }, userId: string): void;
  /** Validates an owner's requested selection and returns the columns to store. */
  resolve(
    db: Database,
    input: {
      requested: ChatWorkerSelectionInput;
      userId: string;
      workspace: { id: string; ownerId: string };
      projectId: string | null;
      current: StoredWorkerSelection;
    },
  ): Promise<StoredWorkerSelection>;
  /** Selection columns to change after the chat moved to `projectId` (directory re-derived). */
  rederiveForProject(
    db: Database,
    chat: StoredWorkerSelection,
    projectId: string | null,
  ): Promise<Partial<StoredWorkerSelection>>;
  /** The selection with the owner's signed standing grant attached; refuses a stale selection. */
  attachGrant(
    chat: StoredWorkerSelection,
    signed: { workerId: string; directory: string; grant: ChatWorkerGrant },
  ): StoredWorkerSelection;
};

/** The ACP facts about one chat the chatroom reads in-band; `null` session means Radium's own agent. */
export type AcpSessionInfo = {
  workspaceId: string;
  workerId: string;
  agentId: string;
  profile: AcpProfile;
  backend: AcpBackend;
  agentVersion: string;
  cwd: string;
  sessionId: string | null;
  /** A turn is in flight in the agent session. */
  busy: boolean;
  /** The signed audience binding only, for the `chat.deleted` snapshot a job handler consumes. */
  bindingVersion: number | null;
  bindingScope: ChatRow["scope"] | null;
  bindingMembers: string[] | null;
  bindingSignerKeyId: string | null;
  bindingSignature: Uint8Array | null;
  sessionProofKind: "worker" | "import" | null;
  sessionProofSignerKeyId: string | null;
  sessionProofSignature: Uint8Array | null;
};

/** One ACP binding as chat lists show it (agent display name, whether a turn is in flight). */
export type AcpSessionSummary = {
  chatId: string;
  agentId: string;
  name: string;
  workerId: string;
  busy: boolean;
};

/**
 * The ACP read/write surface chatroom needs synchronously (session presence and binding checks
 * decide whose agent a chat is), owned by the ACP domain and injected by the host. Lifecycle
 * reactions to a deleted chat ride the `chat.deleted` outbox job instead of a direct call.
 */
export type AcpChatPort = {
  sessionForChat(db: Database, chatId: string): Promise<AcpSessionInfo | null>;
  sessionsForChats(db: Database, chatIds: string[]): Promise<AcpSessionSummary[]>;
  /**
   * Verifies the next signed binding for `chat` in the caller's transaction and stores it
   * (compare-and-set on the stored version). `false` means the binding changed meanwhile;
   * an invalid binding throws the ACP refusal, as before extraction.
   */
  verifyAndApplyNextBinding(
    tx: Database,
    input: {
      chatId: string;
      chat: { id: string; e2eeId: string; userId: string };
      scope: ChatRow["scope"];
      members: string[];
      binding: {
        version: number;
        scope: ChatRow["scope"];
        members: string[];
        signerKeyId: string;
        signature: Uint8Array;
      };
    },
  ): Promise<boolean>;
  /** Marks the chat user-titled, so agent titles stop replacing the reader's rename. */
  markUserTitled(tx: Database, chatId: string): Promise<void>;
  /** Tells the chat's readers to refetch its ACP state. Call after commit. */
  announceChange(
    db: Database,
    kv: Kv,
    chat: { id: string; userId: string; scope: ChatRow["scope"]; workspaceId: string },
    workspace: { id: string; ownerId: string },
  ): Promise<void>;
};

/** The downlink notices chatroom sends Workers (they re-read the named state over HTTP). */
export type ChatWorkerNotice = "acp-commands" | "acp-warm";

/** Tells Workers to re-read state, after the write committed. Owned by the workers domain. */
export type ChatWorkerNotifier = (
  kv: Kv,
  workerIds: Iterable<string>,
  notice: ChatWorkerNotice,
) => Promise<void>;

/**
 * What every procedure receives. Middleware (`sessionProcedure`, `workspaceProcedure`, …) adds the
 * verified identity on top; nothing here is authenticated yet. The trailing ports are
 * extension points owned by domains outside the platform and wired by the host composition
 * root (`createServices` in `packages/server`); each is `null` when the host provides no
 * implementation, and platform code must then behave as if that domain does not exist (fail
 * closed where the answer would grant access).
 */
export type Context = {
  /** Validated server configuration (secrets included: never return it to clients). */
  env: ServerEnv;
  db: Database;
  kv: Kv;
  bus: Bus;
  blobs: Blobs;
  /** The process's Better Auth instance; `sessionProcedure` reads the session through it. */
  auth: Auth;
  /** Encrypted credential storage; write-only from clients' point of view (never return values). */
  secrets: SecretStore;
  /** Headers of the HTTP request, or of the WebSocket upgrade request for socket calls. */
  headers: Headers;
  /**
   * The client's address (`src/http/client-address.ts`): proxy-named with `AUTH_PROXY_SECRET`,
   * else the socket peer; `null` when the runtime exposes neither. For rate-limit keys and audit,
   * never for authorization.
   */
  clientAddress: string | null;
  /** Values a WebSocket client sent with `connectionParams` (Worker JWT); `null` over HTTP. */
  connectionParams: Record<string, string | undefined> | null;
  /** Worker access token issuer; `workerProcedure` (workers domain) verifies tokens with it. */
  workerIssuer: WorkerIssuerPort | null;
  /** Gateway-owned routability check for stored default/title models; see {@link RoutableModels}. */
  routableModels: RoutableModels | null;
  /** Gateway-owned routable listing for ACP agent environments; see {@link RoutableModelList}. */
  routableModelList: RoutableModelList | null;
  /** Chatroom-owned chat visibility check; see {@link ChatReader}. */
  canReadChat: ChatReader | null;
  /** Workers-owned roster admission; see {@link AdmitRosterWorkers}. */
  admitRosterWorkers: AdmitRosterWorkers | null;
  /** Workers-owned trust-change notice; see {@link NotifyWorkspaceWorkers}. */
  notifyWorkspaceWorkers: NotifyWorkspaceWorkers | null;
  /**
   * Notifications-owned best-effort notify; see {@link NotificationPort}. `null` when the host
   * wires no notifications domain, so producers record their event without notifying.
   */
  notifyBestEffort: NotificationPort | null;
  /** Gateway-owned internal model creation; see {@link CompletionPort}. Chatroom turns/titles. */
  completionModel: CompletionPort | null;
  connectors?: ConnectorPort;
  /** Gateway-owned internal extraction model; see {@link DecisionsExtractionPort}. Chatroom titles. */
  decisionsExtraction: DecisionsExtractionPort | null;
  /** Workers-owned chat Worker-selection policy; see {@link WorkerSelectionPort}. */
  workerSelection: WorkerSelectionPort | null;
  /** ACP-owned chat session reads and binding writes; see {@link AcpChatPort}. */
  acpChat: AcpChatPort | null;
  /** Workers-owned downlink notice for chatroom lifecycle changes; see {@link ChatWorkerNotifier}. */
  notifyChatWorkers: ChatWorkerNotifier | null;
};

/**
 * Everything {@link createContext} needs from the host's services. The host's `Services`
 * satisfies this structurally; platform code never imports the host's services type.
 */
export interface ContextDependencies {
  env: ServerEnv;
  ports: { db: Database; kv: Kv; bus: Bus; blobs: Blobs };
  auth: Auth;
  secrets: SecretStore;
  workerIssuer?: WorkerIssuerPort | null;
  routableModels?: RoutableModels | null;
  routableModelList?: RoutableModelList | null;
  canReadChat?: ChatReader | null;
  admitRosterWorkers?: AdmitRosterWorkers | null;
  notifyWorkspaceWorkers?: NotifyWorkspaceWorkers | null;
  notifyBestEffort?: NotificationPort | null;
  completionModel?: CompletionPort | null;
  connectors?: ConnectorPort;
  decisionsExtraction?: DecisionsExtractionPort | null;
  workerSelection?: WorkerSelectionPort | null;
  acpChat?: AcpChatPort | null;
  notifyChatWorkers?: ChatWorkerNotifier | null;
}

export interface ContextSource {
  /** The HTTP request, or the WebSocket upgrade request for socket calls. */
  request: Request;
  connectionParams: Record<string, string | undefined> | null;
}

export async function createContext(
  services: ContextDependencies,
  source: ContextSource,
): Promise<Context> {
  const { ports } = services;
  return {
    env: services.env,
    db: ports.db,
    kv: ports.kv,
    bus: ports.bus,
    blobs: ports.blobs,
    auth: services.auth,
    secrets: services.secrets,
    headers: source.request.headers,
    clientAddress: await clientAddress(source.request, services.env),
    connectionParams: source.connectionParams,
    workerIssuer: services.workerIssuer ?? null,
    routableModels: services.routableModels ?? null,
    routableModelList: services.routableModelList ?? null,
    canReadChat: services.canReadChat ?? null,
    admitRosterWorkers: services.admitRosterWorkers ?? null,
    notifyWorkspaceWorkers: services.notifyWorkspaceWorkers ?? null,
    notifyBestEffort: services.notifyBestEffort ?? null,
    completionModel: services.completionModel ?? null,
    connectors: services.connectors,
    decisionsExtraction: services.decisionsExtraction ?? null,
    workerSelection: services.workerSelection ?? null,
    acpChat: services.acpChat ?? null,
    notifyChatWorkers: services.notifyChatWorkers ?? null,
  };
}
