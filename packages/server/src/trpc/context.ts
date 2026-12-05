import type { Auth } from "../auth/auth";
import type { ServerEnv } from "../env";
import { clientAddress } from "../http/client-address";
import type { Services } from "../http/services";
import type { Blobs } from "../ports/blobs";
import type { Bus } from "../ports/bus";
import type { Kv } from "../ports/kv";
import type { SecretStore } from "../secrets/store";
import type { Database } from "../ports/types";
import type { WorkerIssuer } from "../workers/issuer";

/**
 * What every procedure receives. Middleware (`sessionProcedure`, `workspaceProcedure`, …) adds the
 * verified identity on top; nothing here is authenticated yet.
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
  /** Issuer of Worker access tokens; `workerProcedure` verifies tokens with it. */
  workerIssuer: WorkerIssuer | null;
};

export interface ContextSource {
  /** The HTTP request, or the WebSocket upgrade request for socket calls. */
  request: Request;
  connectionParams: Record<string, string | undefined> | null;
}

export async function createContext(services: Services, source: ContextSource): Promise<Context> {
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
    workerIssuer: services.workerIssuer,
  };
}
