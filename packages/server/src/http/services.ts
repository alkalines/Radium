import { createChatroom, type ChatroomService } from "chatroom";
import { createGateway, createGatewayDeps, gatewayConfig, type GatewayService } from "gateway";
import { type Auth, createAuth } from "platform/auth/auth";
import { newId } from "platform/db/id";
import { workspaces } from "platform/db/schema/workspaces";
import { readEnv, type ServerEnv } from "platform/env";
import { type ChatStreams, createChatStreams } from "platform/live/chat-streams";
import { createSocketSessions, type SocketSessions } from "platform/live/sockets";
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
  NotificationPort,
  NotifyWorkspaceWorkers,
  RoutableModels,
  WorkerSelectionPort,
} from "platform/trpc/context";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import { authorizeChat } from "chatroom/chats/access";
import { createAcpChatPort } from "../acp/chat-port";
import { createOpaqueHooks } from "../e2ee/hooks";
import { routableModelSlugs } from "gateway/routable";
import { notifyBestEffort } from "../notifications/notify";
import { notifySession } from "../notifications/session";
import { TelemetryCapture } from "../telemetry/capture";
import { buildWorkerChatTools, workerCodeModeInteractions } from "../workers/chat-tools";
import { notifyWorkers, notifyWorkspaceWorkers } from "../workers/downlink";
import { loadWorkerIssuer, type WorkerIssuer } from "../workers/issuer";
import { admitRosterWorkers } from "../workers/keys";
import {
  attachChatWorkerGrant,
  chatWorkerSelection,
  NO_WORKER_SELECTION,
  rederiveForProject,
  requireWorkerConfigurationAuthority,
  resolveChatWorkerSelection,
} from "../workers/selection";
import { createWorkerSockets, type WorkerSockets } from "../workers/sockets";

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
  canReadChat: ChatReader;
  admitRosterWorkers: AdmitRosterWorkers;
  notifyWorkspaceWorkers: NotifyWorkspaceWorkers;
  notifyBestEffort: NotificationPort;
  /** Gateway internal-model creation for chatroom turns/titles (see `CompletionPort`). */
  completionModel: CompletionPort;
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
      capture: (start) =>
        new TelemetryCapture(
          {
            db: ports.db,
            kv: ports.kv,
            secrets,
            bus: ports.bus,
            authSecret: env.BETTER_AUTH_SECRET,
          },
          start,
        ),
      notify: (db, input) => notifyBestEffort(db, input),
    }),
  );
  // Composition root for the chatroom package: the adapters its ports name — gateway internal
  // model (over the service above), the workers selection policy and chat tools (the approval
  // secret stays here), the ACP chat port, and the notifications session delivery. Chatroom
  // imports none of those domains.
  const completionModel: CompletionPort = (context, modelId, selection) =>
    gateway.createInternalModel(context, modelId, selection);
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
    chatTools: {
      buildWorkerTools: (deps, scope) =>
        buildWorkerChatTools({ ...deps, authSecret: env.BETTER_AUTH_SECRET }, scope),
      codeModeInteractions: workerCodeModeInteractions,
    },
    acpChat,
    notifySession: (deps, input) => notifySession(deps, input),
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
    canReadChat: async (db, chatId, userId) => (await authorizeChat(db, chatId, userId)) !== null,
    admitRosterWorkers,
    notifyWorkspaceWorkers: (db, kv, workspaceId) =>
      notifyWorkspaceWorkers(db, kv, workspaceId, "trust"),
    notifyBestEffort: (db, input) => notifyBestEffort(db, input),
    completionModel,
    workerSelection,
    acpChat,
    notifyChatWorkers,
  };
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
