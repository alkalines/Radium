import type { Kv } from "../ports/kv";
import { appendToLog, type LiveTopic } from "./log";

/**
 * One tRPC query key prefix to invalidate: a procedure path (`["workspaces", "list"]`, or a
 * router prefix such as `["workspaces"]`) and optionally the input fields queries must match.
 * The web client turns it into a TanStack Query filter on tRPC's `[path, { input }]` keys.
 */
export interface InvalidationKey {
  path: string[];
  input?: Record<string, unknown>;
}

export interface Invalidation {
  keys: InvalidationKey[];
}

/**
 * Entries kept per user: far more than a Tab misses during a reconnect. A Tab that resumes from
 * further back (hidden for long, or past the TTL) gets a reset and refetches every query.
 */
const FEED_MAX_LEN = 200;
const FEED_TTL_MS = 24 * 60 * 60_000;

/** The per-user invalidation feed (`live.invalidations`). */
export function invalidationFeed(userId: string): LiveTopic {
  return { name: `user:${userId}`, maxLen: FEED_MAX_LEN, ttlMs: FEED_TTL_MS };
}

/**
 * Tells every Tab of `userIds` to refetch queries under `keys`. Call it **after** the write's
 * transaction committed: invalidating earlier lets a Tab refetch the old data and keep it.
 * Delivery is best effort (a crash between commit and append loses it; the next refetch on focus
 * or reconnect heals it); state that must not be lost goes through the jobs outbox instead.
 */
export async function invalidate(
  kv: Kv,
  userIds: Iterable<string>,
  keys: InvalidationKey[],
): Promise<void> {
  const entry = JSON.stringify({ keys } satisfies Invalidation);
  await Promise.all(
    [...new Set(userIds)].map((userId) => appendToLog(kv, invalidationFeed(userId), [entry])),
  );
}
