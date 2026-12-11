import {
  WORKER_ONLINE_WINDOW_MS,
  workerSandboxCapabilitySchema,
  type WorkerSandboxCapability,
} from "contracts/worker/presence";
import { and, eq, sql } from "drizzle-orm";

import { workers } from "platform/db/schema/workers";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";

/*
 * Worker presence is advisory display state: a Valkey key per Worker holding its last heartbeat
 * (ms), expiring with the online window, so an offline Worker simply has no key. It never grants or
 * blocks dispatch. The reported temp directory is durable (`workers.temp_directory`): chats of an
 * offline Worker still derive their directory from it. The reported Docker Sandboxes capability
 * rides alongside under its own expiring key: labelling only, never authorization.
 */

function presenceKey(workerId: string) {
  return `worker:presence:${workerId}`;
}

function sandboxKey(workerId: string) {
  return `worker:sandbox:${workerId}`;
}

/**
 * Records a heartbeat of `workerId` and, when it changed, its temp directory. The directory write
 * touches no row in the steady state. When `sandbox` is reported it replaces any stored sandbox
 * capability under the same window; an absent capability clears it (an older Worker, or one that
 * stopped reporting `sbx`, must not leave a stale available capability behind). Resolves whether
 * the presence key was absent before this write — the Worker is returning from offline past the
 * online window — so the caller can announce the transition; steady-state beats resolve `false`.
 * Two heartbeats racing the same expiry may both resolve `true`; the duplicate announcement is
 * harmless.
 */
export async function reportPresence(
  deps: { db: Database; kv: Kv },
  workerId: string,
  tempDirectory: string,
  sandbox?: WorkerSandboxCapability,
): Promise<boolean> {
  const wasPresent = (await deps.kv.get(presenceKey(workerId))) !== null;
  await Promise.all([
    deps.kv.set(presenceKey(workerId), String(Date.now()), { ttlMs: WORKER_ONLINE_WINDOW_MS }),
    sandbox !== undefined
      ? deps.kv.set(sandboxKey(workerId), JSON.stringify(sandbox), {
          ttlMs: WORKER_ONLINE_WINDOW_MS,
        })
      : deps.kv.delete(sandboxKey(workerId)),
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
  return !wasPresent;
}

/**
 * The last reported sandbox capability of each Worker still inside the online window, parsed
 * against the shared contract; malformed or absent values are simply missing from the map.
 */
export async function sandboxCapability(
  kv: Kv,
  workerIds: string[],
): Promise<Map<string, WorkerSandboxCapability>> {
  const capabilities = new Map<string, WorkerSandboxCapability>();
  if (workerIds.length === 0) return capabilities;
  const values = (await kv.command("MGET", workerIds.map(sandboxKey))) as (string | null)[];
  workerIds.forEach((id, index) => {
    const value = values[index];
    if (!value) return;
    try {
      const parsed = workerSandboxCapabilitySchema.safeParse(JSON.parse(value));
      if (parsed.success) capabilities.set(id, parsed.data);
    } catch {
      // A malformed capability labels nothing.
    }
  });
  return capabilities;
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
  await kv.delete(presenceKey(workerId), sandboxKey(workerId));
}
