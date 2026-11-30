import type { Bus } from "../ports/bus";
import type { Kv } from "../ports/kv";
import { type LiveTopic, readLog, topicKeys } from "./log";

/**
 * What a follower yields, each with the offset to resume after.
 *
 * - `sync` comes first, then again whenever the follower fell behind what the log retains.
 *   `reset: true` means entries were missed (the resume offset was trimmed or expired, or the
 *   follower lagged past the length cap): the consumer must refetch whatever the topic tracks.
 *   Its offset gives every subscription a resume point even before its first entry.
 * - `entry` is one appended entry, in log order.
 */
export type FollowEvent =
  | { id: string; type: "sync"; reset: boolean }
  | { id: string; type: "entry"; data: string };

export interface FollowOptions {
  topic: LiveTopic;
  /** Resume after this offset (a previous event's `id`); `null` starts at `from`. */
  after: string | null;
  /** Where a follower without `after` starts: new entries only, or every retained entry. */
  from: "start" | "end";
  signal?: AbortSignal;
  /** Entries read per round trip. */
  batch?: number;
  /**
   * Re-read interval without a wake. Bus delivery is at-most-once (a Valkey reconnect drops
   * messages), so this bounds how long a lost wake can delay an entry.
   */
  pollMs?: number;
}

const DEFAULT_BATCH = 100;
const DEFAULT_POLL_MS = 30_000;

/**
 * Replays a topic after an offset, then tails it until the topic closes or `signal` aborts.
 *
 * Fan-out: every append publishes the topic's channel on the process-wide `bus`, which holds one
 * Valkey subscription per channel no matter how many local followers share it; a wake makes each
 * follower read on from its own offset (`XRANGE`). No follower holds a blocking Valkey connection.
 * The channel is subscribed before the first read, so an append between the read and the wait
 * still wakes it.
 */
export async function* followLog(
  ports: { kv: Kv; bus: Bus },
  options: FollowOptions,
): AsyncGenerator<FollowEvent, void> {
  const { topic, signal } = options;
  const batch = options.batch ?? DEFAULT_BATCH;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  let woken = false;
  let wake: (() => void) | null = null;
  const unsubscribe = await ports.bus.subscribe(topicKeys(topic).channel, () => {
    woken = true;
    wake?.();
  });

  try {
    let after = options.after;
    let first = true;

    while (!signal?.aborted) {
      woken = false;
      const page = await readLog(ports.kv, topic, { after, from: options.from, count: batch });

      if (first || page.gap) yield { id: page.offset, type: "sync", reset: page.gap };
      first = false;

      for (const entry of page.entries) yield { id: entry.id, type: "entry", data: entry.data };
      after = page.entries.at(-1)?.id ?? page.offset;

      // A full page may have more behind it; read on before waiting.
      if (page.entries.length === batch) continue;
      if (page.closed) return;
      if (woken) continue;

      const { promise, resolve } = Promise.withResolvers<void>();
      const onAbort = () => resolve();
      wake = resolve;
      const timer = setTimeout(resolve, pollMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await promise;
      } finally {
        wake = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }
  } finally {
    await unsubscribe();
  }
}
