import { Effect, Option, PubSub, Stream } from "effect";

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
 * Valkey subscription per channel no matter how many local followers share it; a wake publishes
 * into the follower's own sliding `PubSub` (capacity 1: wakes coalesce, because the follower
 * re-reads from its own offset anyway) and the follower reads on (`XRANGE`). No follower holds a
 * blocking Valkey connection. The bus subscription is scoped and established before the first
 * read, so an append between the read and the wait still wakes it and leaving the follower (end,
 * abort, or generator `return()`) always unsubscribes.
 *
 * The fan-out is an Effect `Stream` island (`paginate` over `readLog` pages, `PubSub` wakes
 * raced against the poll interval and the abort signal), bridged to an async generator by
 * `Stream.toAsyncIterable` at this module's edge so no Effect type leaks into the ports or
 * callers; see the `effect-live-layer-pilot` change's `design.md` for the measurement behind
 * keeping it.
 */
export async function* followLog(
  ports: { kv: Kv; bus: Bus },
  options: FollowOptions,
): AsyncGenerator<FollowEvent, void> {
  for await (const event of Stream.toAsyncIterable(followStream(ports, options))) {
    yield event;
  }
}

interface FollowState {
  after: string | null;
  first: boolean;
  /**
   * Whether the next step may read immediately. A short page means the follower is caught up, so
   * the next step first waits for a wake (or the poll interval, or abort); a full page reads on.
   */
  ready: boolean;
}

/** The Effect fan-out as a stream; the scope that owns its PubSub subscription and bus listener closes with the stream. */
function followStream(
  ports: { kv: Kv; bus: Bus },
  options: FollowOptions,
): Stream.Stream<FollowEvent, unknown> {
  const { topic, signal } = options;
  const batch = options.batch ?? DEFAULT_BATCH;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  const aborted: Effect.Effect<void> =
    signal === undefined
      ? Effect.never
      : Effect.callback<void>((resume) => {
          if (signal.aborted) {
            resume(Effect.void);
            return;
          }
          const onAbort = () => resume(Effect.void);
          signal.addEventListener("abort", onAbort, { once: true });
          return Effect.sync(() => signal.removeEventListener("abort", onAbort));
        });

  return Stream.unwrap(
    Effect.gen(function* () {
      const pubsub = yield* PubSub.sliding<string>(1);
      const subscription = yield* PubSub.subscribe(pubsub);
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            ports.bus.subscribe(topicKeys(topic).channel, () => {
              PubSub.publishUnsafe(pubsub, "");
            }),
          catch: (error) => error,
        }),
        (unsubscribe) =>
          Effect.ignore(
            Effect.tryPromise({
              try: () => unsubscribe(),
              catch: (error) => error,
            }),
          ),
      );

      const waitForWake = Effect.race(
        Effect.race(
          PubSub.take(subscription).pipe(Effect.as("wake" as const)),
          Effect.sleep(pollMs).pipe(Effect.as("poll" as const)),
        ),
        aborted.pipe(Effect.as("abort" as const)),
      );

      const page = (
        state: FollowState,
      ): Effect.Effect<
        readonly [ReadonlyArray<FollowEvent>, Option.Option<FollowState>],
        unknown
      > =>
        Effect.gen(function* () {
          if (signal?.aborted) return [[], Option.none()] as const;

          if (!state.ready) {
            yield* waitForWake;
            if (signal?.aborted) return [[], Option.none()] as const;
          }

          const read = yield* Effect.tryPromise({
            try: () =>
              readLog(ports.kv, topic, { after: state.after, from: options.from, count: batch }),
            catch: (error) => error,
          });

          const events: FollowEvent[] = [];
          if (state.first || read.gap) {
            events.push({ id: read.offset, type: "sync", reset: read.gap });
          }
          for (const entry of read.entries) {
            events.push({ id: entry.id, type: "entry", data: entry.data });
          }

          const after = read.entries.at(-1)?.id ?? read.offset;

          // A full page may have more behind it; read on before waiting. This check comes before
          // `closed` (as in the legacy follower): a closed topic reports `closed` on every page,
          // so checking it first would end the follow after the first full page.
          if (read.entries.length === batch) {
            return [events, Option.some({ after, first: false, ready: true })] as const;
          }
          if (read.closed) return [events, Option.none()] as const;

          return [events, Option.some({ after, first: false, ready: false })] as const;
        });

      return Stream.paginate<FollowState, FollowEvent, unknown>(
        { after: options.after, first: true, ready: true },
        page,
      );
    }),
  );
}
