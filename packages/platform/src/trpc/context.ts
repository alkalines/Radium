import type { NotificationKind } from "contracts/notifications/contract";
import type { WorkerIdentity } from "contracts/worker/auth";

import type { Auth } from "../auth/auth";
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
  canReadChat?: ChatReader | null;
  admitRosterWorkers?: AdmitRosterWorkers | null;
  notifyWorkspaceWorkers?: NotifyWorkspaceWorkers | null;
  notifyBestEffort?: NotificationPort | null;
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
    canReadChat: services.canReadChat ?? null,
    admitRosterWorkers: services.admitRosterWorkers ?? null,
    notifyWorkspaceWorkers: services.notifyWorkspaceWorkers ?? null,
    notifyBestEffort: services.notifyBestEffort ?? null,
  };
}
