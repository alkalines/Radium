import { tracked } from "@trpc/server";
import { z } from "zod";

import type { Bus } from "../ports/bus";
import type { Kv } from "../ports/kv";
import { followLog } from "./follow";
import { LOG_OFFSET, type LiveTopic } from "./log";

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
 * Serves a topic as a tRPC subscription: replays entries after `lastEventId`, then tails until
 * the topic closes or the client leaves. Return it from a `.subscription()` resolver whose
 * procedure middleware already authorized the caller for `topic` (`sessionProcedure` for a
 * user's own feed); authorization happens once per (re)subscribe, and socket lifecycle
 * (`./sockets.ts`) ends subscriptions of sessions that end later.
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
    parse(data: string): T;
  },
) {
  const events = followLog(ports, {
    topic: options.topic,
    after: options.lastEventId ?? null,
    from: options.from,
    signal: options.signal,
  });

  for await (const event of events) {
    const value: LiveEvent<T> =
      event.type === "sync"
        ? { type: "sync", reset: event.reset }
        : { type: "entry", data: options.parse(event.data) };
    yield tracked(event.id, value);
  }
}
