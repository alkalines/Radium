import { WORKER_ONLINE_WINDOW_MS } from "contracts/worker/presence";
import { and, eq, sql } from "drizzle-orm";

import { workers } from "platform/db/schema/workers";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";

/*
 * Worker presence is advisory display state: a Valkey key per Worker holding its last heartbeat
 * (ms), expiring with the online window, so an offline Worker simply has no key. It never grants or
 * blocks dispatch. The reported temp directory is durable (`workers.temp_directory`): chats of an
 * offline Worker still derive their directory from it.
 */

function presenceKey(workerId: string) {
  return `worker:presence:${workerId}`;
}

/**
 * Records a heartbeat of `workerId` and, when it changed, its temp directory. The directory write
 * touches no row in the steady state.
 */
export async function reportPresence(
  deps: { db: Database; kv: Kv },
  workerId: string,
  tempDirectory: string,
): Promise<void> {
  await Promise.all([
    deps.kv.set(presenceKey(workerId), String(Date.now()), { ttlMs: WORKER_ONLINE_WINDOW_MS }),
    deps.db
      .update(workers)
      .set({ tempDirectory })
      .where(
        and(
          eq(workers.id, workerId),
          sql`${workers.tempDirectory} is distinct from ${tempDirectory}`,
        ),
      ),
  ]);
}

/** Last heartbeat (epoch ms) of each Worker still inside the online window. */
export async function lastSeen(kv: Kv, workerIds: string[]): Promise<Map<string, number>> {
  const seen = new Map<string, number>();
  if (workerIds.length === 0) return seen;
  const values = (await kv.command("MGET", workerIds.map(presenceKey))) as (string | null)[];
  workerIds.forEach((id, index) => {
    const value = values[index];
    if (value) seen.set(id, Number(value));
  });
  return seen;
}

/** Drops a revoked Worker's presence at once instead of letting it expire. */
export async function clearPresence(kv: Kv, workerId: string): Promise<void> {
  await kv.delete(presenceKey(workerId));
}
