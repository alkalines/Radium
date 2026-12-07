import { and, eq } from "drizzle-orm";

import { workers } from "platform/db/schema/workers";
import { appendToLog, type LiveTopic } from "platform/live/log";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";

/**
 * What changed for a Worker; the Worker re-reads that state over HTTP. `tasks`: new work assigned.
 * `trust`: the workspace roster or key epoch changed. `gateway`: its Gateway access changed.
 * `worker`: its own metadata changed. `acp-commands`: ACP commands are waiting. `acp-warm`: a chat
 * started being watched (or its binding changed). `acp-answers`: an interaction was answered.
 * `acp-definitions`: the workspace's ACP agent definitions changed. `local-ai`: local-AI commands
 * are waiting (the Worker re-reads its queued commands and reports engine/model state).
 */
export type WorkerNotice =
  | "tasks"
  | "trust"
  | "gateway"
  | "worker"
  | "acp-commands"
  | "acp-warm"
  | "acp-answers"
  | "acp-definitions"
  | "local-ai";

/** Notices are tiny and idempotent; a Worker behind the cap gets a reset and re-reads everything. */
const DOWNLINK_MAX_LEN = 100;
const DOWNLINK_TTL_MS = 24 * 60 * 60_000;

/** The per-Worker downlink (`worker.downlink`). */
export function workerDownlink(workerId: string): LiveTopic {
  return { name: `worker:${workerId}`, maxLen: DOWNLINK_MAX_LEN, ttlMs: DOWNLINK_TTL_MS };
}

/**
 * Tells `workerIds` to re-read state of `notice`. Call **after** the write's transaction committed.
 * Best effort like the user feed: a lost notice is healed by the Worker's re-read on reconnect
 * (`sync`) and, for tasks, by its periodic re-read.
 */
export async function notifyWorkers(
  kv: Kv,
  workerIds: Iterable<string>,
  notice: WorkerNotice,
): Promise<void> {
  const entry = JSON.stringify({ notice });
  await Promise.all(
    [...new Set(workerIds)].map((id) => appendToLog(kv, workerDownlink(id), [entry])),
  );
}

/** {@link notifyWorkers} for every active Worker of a workspace. Call after commit. */
export async function notifyWorkspaceWorkers(
  db: Database,
  kv: Kv,
  workspaceId: string,
  notice: WorkerNotice,
): Promise<void> {
  const active = await db
    .select({ id: workers.id })
    .from(workers)
    .where(and(eq(workers.workspaceId, workspaceId), eq(workers.status, "active")));
  await notifyWorkers(
    kv,
    active.map((worker) => worker.id),
    notice,
  );
}
