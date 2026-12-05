import { WORKER_SOCKET_CLOSE_CODE } from "contracts/worker/auth";

import type { Bus } from "platform/ports/bus";
import type { OpenSocket } from "platform/trpc/ws-bridge";
import type { WorkerIssuer } from "./issuer";

/** Bus channel carrying the id of every revoked Worker (`workers.revoke`). */
export const WORKER_REVOKED_CHANNEL = "worker:revoked";

/** `setTimeout` fires at once beyond 2^31-1 ms (tokens live 5 min, so never in practice). */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface WorkerSockets {
  /**
   * Ties a socket whose `connectionParams.token` is a valid Worker access token to that Worker and
   * closes it with {@link WORKER_SOCKET_CLOSE_CODE} when the token expires or the Worker is revoked
   * on any server process. The Worker reconnects with a fresh token and resumes its downlink;
   * a revoked one cannot get a token. Sockets without a valid token are not tracked: every Worker
   * procedure on them already fails.
   */
  track(socket: OpenSocket, token: string): Promise<void>;
}

/**
 * Per-process registry of Worker sockets. Subscriptions authorize once when they start, so without
 * this a revoked Worker's downlink would keep streaming; calls re-check revocation every time.
 */
export function createWorkerSockets({
  bus,
  issuer,
}: {
  bus: Bus;
  issuer: WorkerIssuer | null;
}): WorkerSockets {
  const open = new Map<string, Set<OpenSocket>>();
  let listening: Promise<unknown> | undefined;

  function revoke(workerId: string) {
    const sockets = open.get(workerId);
    if (!sockets) return;
    open.delete(workerId);
    for (const socket of sockets) socket.close(WORKER_SOCKET_CLOSE_CODE, "Worker revoked");
  }

  return {
    async track(socket, token) {
      if (!issuer) return;
      const claims = await issuer.verify(token);
      if (!claims) return;

      // Listen before registering: a revocation published while this socket opens is then seen
      // either here or by the procedure re-check of the subscription that follows.
      listening ??= bus.subscribe(WORKER_REVOKED_CHANNEL, revoke).catch((error: unknown) => {
        listening = undefined;
        throw error;
      });
      await listening;

      let sockets = open.get(claims.workerId);
      if (!sockets) {
        sockets = new Set();
        open.set(claims.workerId, sockets);
      }
      sockets.add(socket);

      const expiry = setTimeout(
        () => socket.close(WORKER_SOCKET_CLOSE_CODE, "Token expired"),
        Math.min(Math.max(claims.expiresAt - Date.now(), 0), MAX_TIMER_MS),
      );
      socket.once("close", () => {
        clearTimeout(expiry);
        const current = open.get(claims.workerId);
        current?.delete(socket);
        if (current?.size === 0) open.delete(claims.workerId);
      });
    },
  };
}
