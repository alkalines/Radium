import {
  createTRPCClient,
  createWSClient,
  httpBatchLink,
  splitLink,
  wsLink,
  type TRPCLink,
} from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { WORKER_SOCKET_CLOSE_CODE } from "contracts/worker/auth";
import type { AppRouter } from "server/trpc";
import { createMachineTokenFetcher } from "./auth/token.js";
import type { AuthOptions } from "./auth/proof.js";
import type { WorkerState } from "./auth/state.js";
import { socketUrl, trpcErrorCode, trpcUrl, type ServerClient } from "./client.js";
import { WorkerAuthError, WorkerProtocolError, type WorkerMetadata } from "./protocol.js";

/** Why the control connection cannot currently report an authorized active identity. */
export type WorkerControlDisconnectReason =
  | "connecting"
  | "token_http_failed"
  | "verifier_auth_rejected"
  | "identity_unavailable"
  | "transport"
  | "shutdown";

/** Current authorization, transport, and active-identity availability. */
export type WorkerControlStatus =
  | { status: "connected"; worker: WorkerMetadata }
  | { status: "disconnected"; reason: WorkerControlDisconnectReason };

/**
 * What the downlink tells the Worker to re-read: `sync` (connected, or notices were missed:
 * re-read everything) or the state a notice names. The `acp-*` notices name the ACP host's
 * pending commands, warm Sessions, answered interactions and agent definitions. `local-ai` names
 * the local-AI host's pending management commands (it re-reads them and reports engine state).
 */
export type WorkerNotice =
  | "sync"
  | "tasks"
  | "trust"
  | "gateway"
  | "worker"
  | "acp-commands"
  | "acp-warm"
  | "acp-answers"
  | "acp-definitions"
  | "local-ai";

/** One outbound connection with diagnostic state and idempotent lifecycle cleanup. */
export interface WorkerControlConnection {
  /**
   * Client of the Worker's machine API: subscriptions over the control socket, queries and
   * mutations over batched HTTP with the bearer access token.
   */
  client: ServerClient;
  /** Register a downlink listener; notices are best effort, so consumers also re-read on a timer. */
  onNotice: (listener: (notice: WorkerNotice) => void) => void;
  /** Snapshot of the socket and this connection's auth/identity state. */
  diagnostics: () => {
    socketConnected: boolean;
    authenticated: boolean;
    identityAvailable: boolean;
    tokenExchangePending: boolean;
    /** Failed socket attempts since the socket was last open. */
    connectionRetries: number;
  };
  /** Stop retries and the downlink, then close the socket; safe to call repeatedly. */
  close: () => Promise<void>;
}

const INITIAL_CHECK_RETRY_MS = 5_000;
const MAX_CHECK_RETRY_MS = 60_000;
/** Pause before subscribing to the downlink again after the server ended it with an error. */
const DOWNLINK_RETRY_MS = 5_000;
const DOWNLINK_RETRY_MAX_MS = 30_000;
/**
 * Socket liveness tolerance: a pong may lag this long (a busy host mid-scan or mid-task) before
 * either side drops the socket. The server uses the same window, so a brief stall on a loaded
 * machine no longer reads as a disconnect.
 */
const PONG_TIMEOUT_MS = 20_000;

/**
 * Start the one control connection of the saved machine identity: a tRPC client whose socket
 * (`/api/ws`) carries the `worker.downlink` subscription and whose HTTP calls carry the access
 * token. Tokens come from the Worker's key (proof exchange) and are cached until shortly before
 * they expire. Ahead of expiry the server asks the client to rotate to a fresh-token socket
 * (make-before-break: subscriptions hand off without a disconnect); the client also reconnects
 * with a fresh token if the socket is ever closed (4401 on revocation, expiry fallback, or
 * transport loss), resuming the downlink.
 *
 * `worker.current` separately verifies that this identity is still authorized: an open socket or a
 * valid token alone does not establish active authority. Reports connected only when the socket is
 * open and matching active metadata was read; refused tokens, stale or foreign metadata and
 * transport loss report disconnected. Once verified, a transiently failed recheck keeps reporting
 * the last verified identity and retries, so one transport hiccup never flaps hosts offline.
 * This module reports identity/control availability; it does not execute jobs.
 */
export function connectWorkerControl(
  state: WorkerState,
  onStatus: (status: WorkerControlStatus) => void,
  options: AuthOptions = {},
): WorkerControlConnection {
  const identity = state.identity;
  if (!identity) throw new WorkerProtocolError("Worker identity is not enrolled");

  const tokens = createMachineTokenFetcher(state, options);
  const listeners = new Set<(notice: WorkerNotice) => void>();
  let closed = false;
  let socketOpen = false;
  let hasOpened = false;
  let connectionRetries = 0;
  let lastWorker: WorkerMetadata | undefined;
  let authenticated = false;
  let tokenFailed = false;
  let tokenExchangePending = false;
  let checking: Promise<void> | undefined;
  /** A check requested while one ran; `now` if any such request may skip the backoff. */
  let checkAgain: "now" | "later" | undefined;
  let checkRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let checkRetryDelay = INITIAL_CHECK_RETRY_MS;
  let downlinkRetryTimer: ReturnType<typeof setTimeout> | undefined;

  const disconnected = (reason: WorkerControlDisconnectReason) => {
    if (!closed) onStatus({ status: "disconnected", reason });
  };

  const reportConnected = () => {
    if (!closed && socketOpen && lastWorker) onStatus({ status: "connected", worker: lastWorker });
  };

  /** The access token for a call or the socket; a failed exchange is reported, then rethrown. */
  const token = async () => {
    tokenExchangePending = true;
    try {
      const value = await tokens.token();
      authenticated = true;
      tokenFailed = false;
      return value;
    } catch (error) {
      authenticated = false;
      tokenFailed = true;
      lastWorker = undefined;
      // The issuer refuses only identities it no longer admits (revoked, re-keyed, archived).
      disconnected(
        error instanceof WorkerAuthError && error.code === "UNAUTHORIZED"
          ? "identity_unavailable"
          : "token_http_failed",
      );
      throw error;
    } finally {
      tokenExchangePending = false;
    }
  };

  const checkIdentity = async () => {
    try {
      const worker = await client.worker.current.query();
      if (
        worker.status !== "active" ||
        worker.workerId !== identity.workerId ||
        worker.workspaceId !== identity.workspaceId ||
        worker.identityEpoch !== identity.identityEpoch
      ) {
        lastWorker = undefined;
        disconnected("identity_unavailable");
        scheduleCheckRetry();
        return;
      }
      lastWorker = worker;
      checkRetryDelay = INITIAL_CHECK_RETRY_MS;
      reportConnected();
    } catch (error) {
      if (trpcErrorCode(error) === "UNAUTHORIZED") {
        lastWorker = undefined;
        disconnected("verifier_auth_rejected");
      } else if (!tokenFailed && !lastWorker) {
        // No verified identity to keep reporting yet. A failed token exchange was already
        // reported by `token()`, which also cleared any verified identity.
        disconnected("transport");
      }
      // A transient failure after a successful verification keeps the last verified identity
      // and the connected report: flapping every host offline for one transport hiccup is
      // worse than retrying the check, and every real call still rechecks server-side.
      scheduleCheckRetry();
    }
  };

  /**
   * Re-read `worker.current`. `now` (socket opened, `sync`, `worker` notice) skips a pending
   * backoff; refusals seen on other calls only ask for a check and respect it, so a refused check
   * cannot retrigger itself.
   */
  const requestCheck = (now: boolean) => {
    if (closed) return;
    if (now && checkRetryTimer) {
      clearTimeout(checkRetryTimer);
      checkRetryTimer = undefined;
    }
    if (checkRetryTimer) return;
    if (checking) {
      // Requested while a check runs: its result may predate the cause, so check once more.
      if (now) checkAgain = "now";
      else checkAgain ??= "later";
      return;
    }
    checking = checkIdentity().finally(() => {
      checking = undefined;
      const again = checkAgain;
      checkAgain = undefined;
      if (again) requestCheck(again === "now");
    });
  };

  const scheduleCheckRetry = () => {
    if (closed || checkRetryTimer) return;
    const delay = checkRetryDelay * (0.75 + Math.random() * 0.25);
    checkRetryDelay = Math.min(checkRetryDelay * 2, MAX_CHECK_RETRY_MS);
    checkRetryTimer = setTimeout(() => {
      checkRetryTimer = undefined;
      requestCheck(false);
    }, delay);
  };

  // A token the server refused is dropped, so the next call or socket exchanges a fresh one.
  const dropRefusedTokens: TRPCLink<AppRouter> =
    () =>
    ({ op, next }) =>
      observable((observer) =>
        next(op).subscribe({
          next: (value) => observer.next(value),
          error: (error) => {
            if (trpcErrorCode(error) === "UNAUTHORIZED") {
              tokens.invalidate();
              requestCheck(false);
            }
            observer.error(error);
          },
          complete: () => observer.complete(),
        }),
      );

  const socket = createWSClient({
    // Resolving the URL fetches the token before the socket opens, so a slow or failed exchange
    // never holds an open socket; `connectionParams` then reads the cached token.
    url: async () => {
      await token();
      return socketUrl(state.setup.serverUrl);
    },
    connectionParams: async () => ({ token: await token() }),
    // Detects a dead connection (sleep, network change) so the client reconnects and resumes.
    keepAlive: { enabled: true, intervalMs: 30_000, pongTimeoutMs: PONG_TIMEOUT_MS },
    // Recover promptly once the server answers again instead of the library's 30 s cap; the
    // first retry is immediate (the common case is a rotation or a brief network blip).
    retryDelayMs: (attemptIndex) =>
      attemptIndex === 0 ? 0 : Math.min(1_000 * 2 ** attemptIndex, 10_000),
    onClose: (cause) => {
      if (cause?.code === WORKER_SOCKET_CLOSE_CODE) tokens.invalidate();
    },
  });

  const client = createTRPCClient<AppRouter>({
    links: [
      dropRefusedTokens,
      splitLink({
        condition: (op) => op.type === "subscription",
        true: wsLink({ client: socket }),
        false: httpBatchLink({
          url: trpcUrl(state.setup.serverUrl),
          headers: async () => ({ authorization: `Bearer ${await token()}` }),
        }),
      }),
    ],
  });

  const connectionState = socket.connectionState.subscribe({
    next: (connection) => {
      if (connection.state === "pending") {
        socketOpen = true;
        hasOpened = true;
        connectionRetries = 0;
        reportConnected();
        requestCheck(true);
        return;
      }
      socketOpen = false;
      if (connection.error) connectionRetries += 1;
      // A failed exchange was already reported with its own reason.
      if (tokenFailed) return;
      disconnected(hasOpened || connectionRetries > 0 ? "transport" : "connecting");
    },
  });

  const emit = (notice: WorkerNotice) => {
    if (notice === "sync" || notice === "worker") requestCheck(true);
    for (const listener of listeners) listener(notice);
  };

  let downlink: { unsubscribe: () => void } | undefined;
  let downlinkRetryDelay = DOWNLINK_RETRY_MS;
  const subscribeDownlink = () => {
    downlinkRetryTimer = undefined;
    if (closed) return;
    downlink = client.worker.downlink.subscribe(
      {},
      {
        onData: ({ data: event }) => {
          downlinkRetryDelay = DOWNLINK_RETRY_MS;
          emit(event.type === "sync" ? "sync" : event.data.notice);
        },
        onError: (error) => {
          // The server ended the subscription; the socket stays up. A refused socket token is
          // replaced by reconnecting, which sends fresh `connectionParams`.
          if (trpcErrorCode(error) === "UNAUTHORIZED") socket.connection?.ws.close();
          if (!closed) {
            const delay = downlinkRetryDelay * (0.75 + Math.random() * 0.5);
            downlinkRetryDelay = Math.min(downlinkRetryDelay * 2, DOWNLINK_RETRY_MAX_MS);
            downlinkRetryTimer = setTimeout(subscribeDownlink, delay);
          }
        },
      },
    );
  };
  subscribeDownlink();

  return {
    client,
    onNotice: (listener) => {
      listeners.add(listener);
    },
    diagnostics: () => ({
      socketConnected: socketOpen,
      authenticated,
      identityAvailable: Boolean(lastWorker),
      tokenExchangePending,
      connectionRetries,
    }),
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimeout(checkRetryTimer);
      clearTimeout(downlinkRetryTimer);
      downlink?.unsubscribe();
      connectionState.unsubscribe();
      listeners.clear();
      onStatus({ status: "disconnected", reason: "shutdown" });
      await socket.close();
    },
  };
}
