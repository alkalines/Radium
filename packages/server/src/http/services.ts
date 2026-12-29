import { createChatroom, systemSkills, type ChatroomService } from "chatroom";
import {
  createConnectorPort,
  createGateway,
  createGatewayDeps,
  gatewayConfig,
  type GatewayService,
} from "gateway";
import { type Auth, createAuth } from "platform/auth/auth";
import { newId } from "platform/db/id";
import { workspaces } from "platform/db/schema/workspaces";
import { readEnv, type ServerEnv } from "platform/env";
import { type ChatStreams, createChatStreams } from "platform/live/chat-streams";
import { createSocketSessions, type SocketSessions } from "platform/live/sockets";
import type { OpenSocket } from "platform/trpc/ws-bridge";
import { getPorts } from "platform/ports";
import type { Ports } from "platform/ports/types";
import { loadSecretKeyring } from "platform/secrets/keys";
import { SecretStore } from "platform/secrets/store";
import type {
  AcpChatPort,
  AdmitRosterWorkers,
  ChatReader,
  ChatWorkerNotifier,
  CompletionPort,
  ConnectorPort,
  DecisionsExtractionPort,
  NotificationPort,
  NotifyWorkspaceWorkers,
  RoutableModelList,
  RoutableModels,
  WorkerSelectionPort,
} from "platform/trpc/context";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import { authorizeChat } from "chatroom/chats/access";
import { createAcpChatPort } from "agent-runtime/acp/chat-port";
import { createOpaqueHooks } from "../e2ee/hooks";
import { listRoutableModels, routableModelSlugs } from "gateway/routable";
import { createObservability } from "observability";
import { buildWorkerChatTools, workerCodeModeInteractions } from "agent-runtime/workers/chat-tools";
import { notifyWorkers, notifyWorkspaceWorkers } from "agent-runtime/workers/downlink";
import { loadWorkerIssuer, type WorkerIssuer } from "agent-runtime/workers/issuer";
import { admitRosterWorkers } from "agent-runtime/workers/keys";
import {
  attachChatWorkerGrant,
  chatWorkerSelection,
  NO_WORKER_SELECTION,
  rederiveForProject,
  requireWorkerConfigurationAuthority,
  resolveChatWorkerSelection,
} from "agent-runtime/workers/selection";
import { createWorkerSockets, type WorkerSockets } from "agent-runtime/workers/sockets";

/** Everything a request handler needs, created once per process. */
export interface Services {
  env: ServerEnv;
  ports: Ports;
  auth: Auth;
  secrets: SecretStore;
  /** Closes browser sockets whose session ended (`/api/ws`). */
  sockets: SocketSessions;
  /** Resumable chat generation streams (T6.4). */
  chatStreams: ChatStreams;
  /** Worker access token issuer; `null` without `WORKER_AUTH_PRIVATE_JWK` (Workers refused). */
  workerIssuer: WorkerIssuer | null;
  /** Closes Worker sockets on revocation and token expiry (`/api/ws`). */
  workerSockets: WorkerSockets;
  /** The extracted gateway package, bound to this process's ports, secrets and capture/notify sinks. */
  gateway: GatewayService;
  /** The extracted chatroom package, bound to the gateway/workers/ACP/notify adapters below. */
  chatroom: ChatroomService;
  /** Platform extension ports to the remaining domains, copied onto every request context. */
  routableModels: RoutableModels;
  /** Gateway routable listing for ACP agent environments, adapted to the platform read port. */
  routableModelList: RoutableModelList;
  canReadChat: ChatReader;
  admitRosterWorkers: AdmitRosterWorkers;
  notifyWorkspaceWorkers: NotifyWorkspaceWorkers;
  notifyBestEffort: NotificationPort;
  /** Gateway internal-model creation for chatroom turns/titles (see `CompletionPort`). */
  completionModel: CompletionPort;
  connectors: ConnectorPort;
  /** Gateway internal extraction-model creation for chatroom titles (see `DecisionsExtractionPort`). */
  decisionsExtraction: DecisionsExtractionPort;
  /** Workers chat-selection policy for chatroom (see `WorkerSelectionPort`). */
  workerSelection: WorkerSelectionPort;
  /** ACP chat reads/bindings for chatroom (see `AcpChatPort`). */
  acpChat: AcpChatPort;
  /** Workers downlink notices for chatroom lifecycle changes (see `ChatWorkerNotifier`). */
  notifyChatWorkers: ChatWorkerNotifier;
}

/**
 * Builds the services over existing ports. Fails when the OPAQUE server setup,
 * `SECRET_STORE_KEYS` or the Worker issuer keys are invalid, so a misconfigured server refuses
 * traffic instead of failing every password flow, credential read or Worker connection later.
 * Tests call this with `testEnv` and their own ports.
 */
export async function createServices(env: ServerEnv, ports: Ports): Promise<Services> {
  // Composition root: platform auth takes its OPAQUE hooks (E2EE domain) and personal-workspace
  // provisioner injected, so the platform never imports those domains.
  const auth = createAuth({
    env,
    db: ports.db,
    kv: ports.kv,
    bus: ports.bus,
    opaqueHooks: createOpaqueHooks(ports.db),
    provisionPersonalWorkspace: async (db, userId) => {
      await db.insert(workspaces).values({ id: newId(), ownerId: userId });
    },
  });
  const [keyring, workerIssuer] = await Promise.all([
    loadSecretKeyring(env.SECRET_STORE_KEYS),
    loadWorkerIssuer(env),
    auth.api.validateOpaqueSetup(),
  ]);
  const secrets = new SecretStore(keyring);
  // Composition root for the observability package: the sink adapters its capture factory and
  // notify ports run over (the gateway/chatroom packages consume them through their ports and
  // never import this package).
  const observability = createObservability({
    db: ports.db,
    kv: ports.kv,
    bus: ports.bus,
    secrets,
    authSecret: env.BETTER_AUTH_SECRET,
  });
  // Composition root for the gateway package: its store/ports/secrets, its config values
  // (hash secrets instead of this env), and the telemetry capture + notification sinks the
  // gateway must not import.
  const gateway = createGateway(
    createGatewayDeps({
      db: ports.db,
      kv: ports.kv,
      secrets,
      auth,
      config: gatewayConfig(env),
      workspaceAccess: loadWorkspaceAccess,
      capture: observability.capture,
      notify: (db, input) => observability.notifyBestEffort(db, input),
    }),
  );
  // Composition root for the chatroom package: the adapters its ports name — gateway internal
  // model (over the service above), the workers selection policy and chat tools (the approval
  // secret stays here), the ACP chat port, and the notifications session delivery. Chatroom
  // imports none of those domains.
  const connectors = createConnectorPort(gateway.deps);
  const completionModel: CompletionPort = (context, modelId, selection) =>
    gateway.createInternalModel(context, modelId, selection);
  const decisionsExtraction: DecisionsExtractionPort = (context, modelId) =>
    gateway.createInternalExtractionModel(context, modelId);
  const workerSelection: WorkerSelectionPort = {
    none: NO_WORKER_SELECTION,
    selectionOf: chatWorkerSelection,
    requireConfigurationAuthority: requireWorkerConfigurationAuthority,
    resolve: resolveChatWorkerSelection,
    rederiveForProject,
    attachGrant: attachChatWorkerGrant,
  };
  const acpChat = createAcpChatPort();
  const notifyChatWorkers: ChatWorkerNotifier = (kv, workerIds, notice) =>
    notifyWorkers(kv, workerIds, notice);
  const chatStreams = createChatStreams(ports);
  const chatroom = createChatroom({
    auth,
    db: ports.db,
    kv: ports.kv,
    bus: ports.bus,
    blobs: ports.blobs,
    secrets,
    chatStreams,
    completion: completionModel,
    decisionsExtraction,
    chatTools: {
      systemSkills,
      connectors,
      buildWorkerTools: (deps, scope) =>
        buildWorkerChatTools({ ...deps, authSecret: env.BETTER_AUTH_SECRET }, scope),
      codeModeInteractions: workerCodeModeInteractions,
    },
    acpChat,
    notifySession: (deps, input) => observability.notifySession(deps, input),
  });
  return {
    env,
    ports,
    auth,
    secrets,
    gateway,
    chatroom,
    sockets: createSocketSessions({ auth, bus: ports.bus }),
    chatStreams,
    workerIssuer,
    workerSockets: createWorkerSockets({ bus: ports.bus, issuer: workerIssuer }),
    routableModels: routableModelSlugs,
    // Host adapter for the agent-runtime package's routable read port: the gateway catalogue
    // listing mapped to the summary shape ACP agent environments serve.
    routableModelList: async (db, workspaceId) => {
      // Chat-adjacent listing for agent environments: embedding models cannot chat.
      const routable = (await listRoutableModels(db, workspaceId)).filter(
        ({ model }) => model.type === "chat",
      );
      return routable.map(({ model, providers }) => {
        const offer = providers[0]!.offer;
        return {
          slug: model.slug,
          name: model.name,
          ...(offer.context != null ? { context: offer.context } : {}),
          ...(offer.max_output != null ? { output: offer.max_output } : {}),
        };
      });
    },
    canReadChat: async (db, chatId, userId) => (await authorizeChat(db, chatId, userId)) !== null,
    admitRosterWorkers,
    notifyWorkspaceWorkers: (db, kv, workspaceId) =>
      notifyWorkspaceWorkers(db, kv, workspaceId, "trust"),
    notifyBestEffort: (db, input) => observability.notifyBestEffort(db, input),
    completionModel,
    connectors,
    decisionsExtraction,
    workerSelection,
    acpChat,
    notifyChatWorkers,
  };
}

/**
 * Ties a fresh socket to every lifecycle its credentials carry: the browser session of its upgrade
 * request and, when a token was sent, the Worker it names. The two are independent — a bogus Worker
 * token must not skip session tracking (sign-out would never close the socket), and a session
 * cookie must not skip Worker tracking. Legitimate clients send one credential type; the other
 * track call then finds nothing to register.
 */
export async function trackSocketLifecycle(
  services: Pick<Services, "sockets" | "workerSockets">,
  socket: OpenSocket,
  workerToken: string | undefined,
): Promise<void> {
  await Promise.all([
    services.sockets.track(socket),
    workerToken ? services.workerSockets.track(socket, workerToken) : Promise.resolve(),
  ]);
}

let shared: Promise<Services> | undefined;

/**
 * The process-wide services, created from the environment and the shared ports on first use. A
 * failed start (database down, invalid setup) is retried on the next call.
 */
export function getServices(): Promise<Services> {
  shared ??= (async () => createServices(readEnv(), await getPorts()))().catch((error: unknown) => {
    shared = undefined;
    throw error;
  });
  return shared;
}
