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
  AdmitRosterWorkers,
  ChatReader,
  NotifyWorkspaceWorkers,
  RoutableModels,
} from "platform/trpc/context";
import { authorizeChat } from "../chats/access";
import { createOpaqueHooks } from "../e2ee/hooks";
import { routableModelSlugs } from "../gateway/routable";
import { notifyWorkspaceWorkers } from "../workers/downlink";
import { loadWorkerIssuer, type WorkerIssuer } from "../workers/issuer";
import { admitRosterWorkers } from "../workers/keys";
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
  /** Platform extension ports to the remaining domains, copied onto every request context. */
  routableModels: RoutableModels;
  canReadChat: ChatReader;
  admitRosterWorkers: AdmitRosterWorkers;
  notifyWorkspaceWorkers: NotifyWorkspaceWorkers;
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
  return {
    env,
    ports,
    auth,
    secrets: new SecretStore(keyring),
    sockets: createSocketSessions({ auth, bus: ports.bus }),
    chatStreams: createChatStreams(ports),
    workerIssuer,
    workerSockets: createWorkerSockets({ bus: ports.bus, issuer: workerIssuer }),
    routableModels: routableModelSlugs,
    canReadChat: async (db, chatId, userId) => (await authorizeChat(db, chatId, userId)) !== null,
    admitRosterWorkers,
    notifyWorkspaceWorkers: (db, kv, workspaceId) =>
      notifyWorkspaceWorkers(db, kv, workspaceId, "trust"),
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
