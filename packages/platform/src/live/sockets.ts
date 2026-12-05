import type { Auth } from "../auth/auth";
import { readSession } from "../auth/session";
import type { Bus } from "../ports/bus";
import type { OpenSocket } from "../trpc/ws-bridge";

/** Bus channel carrying the id of every deleted Better Auth session (`databaseHooks` in `auth.ts`). */
export const SESSION_ENDED_CHANNEL = "auth:session-ended";

/** Close code of a socket whose session ended (application range 4000–4999). */
export const SESSION_ENDED_CLOSE_CODE = 4401;

/**
 * How long an ended session id is remembered, so a socket whose session read raced the
 * announcement is still closed. Far longer than one session read.
 */
const ENDED_MEMORY_MS = 60_000;

/** `setTimeout` fires at once beyond 2^31-1 ms; longer expiries are re-checked at that bound. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface SocketSessions {
  /**
   * Ties an opened socket to the Better Auth session of its upgrade request and closes it with
   * {@link SESSION_ENDED_CLOSE_CODE} when that session is deleted on any server process (sign-out,
   * revocation) or expires. Sockets without a session are not tracked: every session procedure
   * on them already fails.
   */
  track(socket: OpenSocket): Promise<void>;
}

/**
 * Per-process registry of browser sockets by session. Subscriptions authorize once when they
 * start, so without this a signed-out Tab's socket would keep streaming them; procedures still
 * re-check the session on every call.
 */
export function createSocketSessions({ auth, bus }: { auth: Auth; bus: Bus }): SocketSessions {
  const open = new Map<string, Set<OpenSocket>>();
  const ended = new Map<string, number>();
  let listening: Promise<unknown> | undefined;

  function endSession(sessionId: string) {
    const now = Date.now();
    for (const [id, forgetAt] of ended) {
      if (forgetAt < now) ended.delete(id);
    }
    ended.set(sessionId, now + ENDED_MEMORY_MS);

    const sockets = open.get(sessionId);
    if (!sockets) return;
    open.delete(sessionId);
    for (const socket of sockets) socket.close(SESSION_ENDED_CLOSE_CODE, "Session ended");
  }

  return {
    async track(socket) {
      let closed = false;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      let sessionId: string | undefined;
      socket.once("close", () => {
        closed = true;
        clearTimeout(expiry);
        if (sessionId === undefined) return;

        const sockets = open.get(sessionId);
        sockets?.delete(socket);
        if (sockets?.size === 0) open.delete(sessionId);
      });

      // Listen before reading the session: an announcement between the read and the
      // registration below is then remembered in `ended` instead of lost.
      listening ??= bus.subscribe(SESSION_ENDED_CHANNEL, endSession).catch((error: unknown) => {
        listening = undefined;
        throw error;
      });
      await listening;

      const current = await readSession(auth, socket.request.headers);
      if (!current || closed) return;

      const { id } = current.session;
      if (ended.has(id)) {
        socket.close(SESSION_ENDED_CLOSE_CODE, "Session ended");
        return;
      }

      sessionId = id;
      let sockets = open.get(id);
      if (!sockets) {
        sockets = new Set();
        open.set(id, sockets);
      }
      sockets.add(socket);

      // Expiry deletes no row until someone reads the session, so it is checked here. Reads made
      // elsewhere may have extended the session meanwhile; then the timer is set again.
      const scheduleExpiryCheck = (expiresAt: number) => {
        expiry = setTimeout(
          async () => {
            try {
              const renewed = await readSession(auth, socket.request.headers);
              if (closed) return;
              if (renewed?.session.id === id) scheduleExpiryCheck(renewed.session.expiresAt);
              else socket.close(SESSION_ENDED_CLOSE_CODE, "Session ended");
            } catch (error) {
              console.error("[sockets] session expiry check failed", error);
              if (!closed) scheduleExpiryCheck(Date.now() + 60_000);
            }
          },
          Math.min(Math.max(expiresAt - Date.now(), 0), MAX_TIMER_MS),
        );
      };
      scheduleExpiryCheck(current.session.expiresAt);
    },
  };
}
