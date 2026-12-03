import { type Auth, createAuth } from "../auth/auth";
import { readEnv, type ServerEnv } from "../env";
import { type ChatStreams, createChatStreams } from "../live/chat-streams";
import { createSocketSessions, type SocketSessions } from "../live/sockets";
import { getPorts } from "../ports";
import type { Ports } from "../ports/types";
import { loadSecretKeyring } from "../secrets/keys";
import { SecretStore } from "../secrets/store";
import { loadWorkerIssuer, type WorkerIssuer } from "../workers/issuer";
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
}

/**
 * Builds the services over existing ports. Fails when the OPAQUE server setup,
 * `SECRET_STORE_KEYS` or the Worker issuer keys are invalid, so a misconfigured server refuses
 * traffic instead of failing every password flow, credential read or Worker connection later.
 * Tests call this with `testEnv` and their own ports.
 */
export async function createServices(env: ServerEnv, ports: Ports): Promise<Services> {
  const auth = createAuth({ env, db: ports.db, kv: ports.kv, bus: ports.bus });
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
