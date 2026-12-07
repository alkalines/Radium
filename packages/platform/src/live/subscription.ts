import { tracked } from "@trpc/server";
import { z } from "zod";

import type { Bus } from "../ports/bus";
import type { Kv } from "../ports/kv";
import { followLog } from "./follow";
import { LOG_OFFSET, type LiveTopic } from "./log";
import { SESSION_ENDED_CHANNEL } from "./sockets";

/**
 * Input every live subscription accepts. `wsLink` and `httpSubscriptionLink` fill `lastEventId`
 * on reconnect with the last `tracked()` ID the client saw; a client may also pass one itself to
 * resume a subscription it stopped (a hidden Tab).
 */
export const liveInput = z.object({
  lastEventId: z.string().regex(LOG_OFFSET).nullish(),
});

/**
 * What a live subscription emits, each `tracked()` by its log offset. `sync` arrives first and
 * whenever entries were missed (`reset: true`: refetch what the topic covers); `entry` carries
 * one appended value.
 */
export type LiveEvent<T> = { type: "sync"; reset: boolean } | { type: "entry"; data: T };

/**
 * Watches one session's end for a follow loop on a transport without socket lifecycle (SSE):
 * `signal` aborts on the {@link SESSION_ENDED_CHANNEL} announcement for the session, or when the
 * periodic re-read stops returning it (a lost announcement, or natural expiry, which announces
 * nothing). Resolves `null` when the session is already gone. {@link SessionEndGuard.release}
 * undoes the watch; a failed re-read is transient and the next check retries, as in `./sockets.ts`.
 */
export interface SessionEndGuard {
  signal: AbortSignal;
  release(): Promise<void>;
}

const DEFAULT_SESSION_CHECK_MS = 30_000;

/**
 * @param currentSessionId Reads the session behind the caller's credentials; `null` once it ended.
 * The first read names the session to watch, so an announcement between the procedure's
 * authorization read and this watch is caught by the re-read after subscribing.
 */
export async function watchSessionEnd(
  bus: Bus,
  currentSessionId: () => Promise<string | null>,
  checkMs: number = DEFAULT_SESSION_CHECK_MS,
): Promise<SessionEndGuard | null> {
  const sessionId = await currentSessionId();
  if (sessionId === null) return null;

  const ended = new AbortController();
  const unsubscribe = await bus.subscribe(SESSION_ENDED_CHANNEL, (announced) => {
    if (announced === sessionId) ended.abort();
  });

  let checking = false;
  const timer = setInterval(() => {
    if (checking || ended.signal.aborted) return;
    checking = true;
    void currentSessionId()
      .then((current) => {
        if (current !== sessionId) ended.abort();
      })
      .catch(() => {
        // Transient read failure: the next check retries rather than ending a live session.
      })
      .finally(() => {
        checking = false;
      });
  }, checkMs);

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    await unsubscribe();
  };

  // The announcement may have raced the subscription above; the re-read closes that window.
  const confirmed = await currentSessionId().catch(() => sessionId);
  if (confirmed !== sessionId) {
    await release();
    return null;
  }

  return { signal: ended.signal, release };
}

/**
 * The signal a follow loop tails on: the client's disconnect signal, plus the session watch when
 * the caller gives `currentSessionId`. Resolves `null` when the watched session already ended;
 * otherwise the caller aborts its follow on `signal` and calls `release` when done. Without a
 * session to watch the gate is the caller's signal untouched, so both transports share one path.
 */
export interface SessionGate {
  signal: AbortSignal | undefined;
  release(): Promise<void>;
}

export async function sessionGate(
  bus: Bus,
  signal: AbortSignal | undefined,
  currentSessionId?: (() => Promise<string | null>) | undefined,
  checkMs?: number,
): Promise<SessionGate | null> {
  if (!currentSessionId) return { signal, release: () => Promise.resolve() };

  const guard = await watchSessionEnd(bus, currentSessionId, checkMs);
  if (!guard) return null;

  return {
    signal: signal ? AbortSignal.any([signal, guard.signal]) : guard.signal,
    release: () => guard.release(),
  };
}

/**
 * Serves a topic as a tRPC subscription: replays entries after `lastEventId`, then tails until
 * the topic closes or the client leaves. Return it from a `.subscription()` resolver whose
 * procedure middleware already authorized the caller for `topic` (`sessionProcedure` for a
 * user's own feed); authorization happens once per (re)subscribe. Over WebSocket, socket
 * lifecycle (`./sockets.ts`) ends subscriptions of sessions that end later; over SSE there is no
 * socket, so pass `currentSessionId` and {@link watchSessionEnd} ends the follow the same way.
 *
 * `parse` decodes an entry's stored string; producers append JSON they built themselves.
 */
export async function* liveSubscription<T>(
  ports: { kv: Kv; bus: Bus },
  options: {
    topic: LiveTopic;
    lastEventId: string | null | undefined;
    /** Start of a subscription without `lastEventId`: new entries only, or every retained one. */
    from: "start" | "end";
    signal: AbortSignal | undefined;
    /** Session behind the caller's credentials (`null` once ended); ends the follow when it ends. */
    currentSessionId?: () => Promise<string | null>;
    /** Re-read interval of the session watch; tests pass a short one. */
    sessionCheckMs?: number;
    parse(data: string): T;
  },
) {
  const gate = await sessionGate(
    ports.bus,
    options.signal,
    options.currentSessionId,
    options.sessionCheckMs,
  );
  if (!gate) return;

  try {
    const events = followLog(ports, {
      topic: options.topic,
      after: options.lastEventId ?? null,
      from: options.from,
      signal: gate.signal,
    });

    for await (const event of events) {
      // The follower may hand over a page it read before the abort; nothing is delivered after.
      if (gate.signal?.aborted) return;
      const value: LiveEvent<T> =
        event.type === "sync"
          ? { type: "sync", reset: event.reset }
          : { type: "entry", data: options.parse(event.data) };
      yield tracked(event.id, value);
    }
  } finally {
    await gate.release();
  }
}
