import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";

import { type ChatRow, chats } from "platform/db/schema/chats";
import { workspaces } from "platform/db/schema/workspaces";
import type { Bus } from "platform/ports/bus";
import { defineScript, type Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";

/*
 * One running generation per chat (docs/deprecated/tasks/14_Backend_Rewrite.md "Chat streams"). The lease
 * `chat:generation:{chatId}` in Valkey names the generation (`streamId`) and who started it; the
 * producing process refreshes it while it runs. It is the lock against concurrent turns (`SET NX`)
 * and the liveness signal the reaper reads: a lease that lapsed means its process died, and the
 * chat's `active_stream_id` is cleared with an `interrupted` mark.
 */

/** How often the producer refreshes its lease. */
export const LEASE_REFRESH_MS = 10_000;
/** A lease not refreshed for this long belongs to a dead process. */
export const LEASE_TTL_MS = 30_000;

const leaseSchema = z.object({ streamId: z.string(), userId: z.string() });
export type GenerationLease = z.infer<typeof leaseSchema>;

function leaseKey(chatId: string) {
  return `chat:generation:${chatId}`;
}

function stopChannel(chatId: string) {
  return `chat:stop:${chatId}`;
}

/** Refreshes or deletes a lease only while it still holds `ARGV[1]` (the producer's own value). */
const touchLease = defineScript(`
  if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
  if ARGV[2] == "0" then return redis.call("DEL", KEYS[1]) end
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
`);

/** The chat's live lease, or `null` when no generation is running anywhere. */
export async function readLease(kv: Kv, chatId: string): Promise<GenerationLease | null> {
  const raw = await kv.get(leaseKey(chatId));
  if (raw === null) return null;
  const parsed = leaseSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : null;
}

/** A running generation's handle in its producing process. */
export type Generation = {
  /** Aborted by `chat.stop` from any process, or when the generation lease is lost. */
  signal: AbortSignal;
  /** Stops refreshing, listening for stops, and releases the lease. Idempotent. */
  release(): Promise<void>;
};

/**
 * Takes the chat's generation lease for `lease.streamId`, or returns `null` when another
 * generation holds it. While held, the lease is refreshed every {@link LEASE_REFRESH_MS} (or
 * `options.refreshMs`) and a stop request for this stream aborts `signal`. A refresh that
 * reports the lease is no longer ours (it expired and a newer turn took it, or it was deleted)
 * aborts `signal` the same way, so a stale producer stops instead of finishing over the newer
 * turn; a failed refresh (a transient Valkey outage) only logs, and the next successful
 * refresh aborting on `0` bounds how long a stale producer can run past its lease.
 */
export async function acquireGeneration(
  ports: { kv: Kv; bus: Bus },
  chatId: string,
  lease: GenerationLease,
  options: { refreshMs?: number } = {},
): Promise<Generation | null> {
  const value = JSON.stringify(lease);
  const key = leaseKey(chatId);
  if (!(await ports.kv.set(key, value, { ttlMs: LEASE_TTL_MS, onlyIfAbsent: true }))) return null;

  const abort = new AbortController();
  let unsubscribe: (() => Promise<void>) | undefined;
  try {
    unsubscribe = await ports.bus.subscribe(stopChannel(chatId), (message) => {
      if (message === lease.streamId) abort.abort(new Error("Generation stopped by the user."));
    });
  } catch (error) {
    await ports.kv.eval(touchLease, [key], [value, "0"]);
    throw error;
  }
  const timer = setInterval(() => {
    ports.kv
      .eval(touchLease, [key], [value, String(LEASE_TTL_MS)])
      .then((result) => {
        // `0` means the lease no longer holds our value: it expired and a newer turn took
        // it, or it was deleted. Abort like a user stop so this producer ends as
        // `interrupted` instead of saving over the newer turn's history.
        if (Number(result) === 0) abort.abort(new Error("Generation lease lost."));
      })
      .catch((error: unknown) => {
        console.error(`[chats] lease refresh for ${chatId} failed`, error);
      });
  }, options.refreshMs ?? LEASE_REFRESH_MS);

  let released = false;
  return {
    signal: abort.signal,
    async release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      await Promise.all([unsubscribe?.(), ports.kv.eval(touchLease, [key], [value, "0"])]);
    },
  };
}

/** Asks the process running `streamId` to stop it; a no-op when that process is gone. */
export async function requestStop(bus: Bus, chatId: string, streamId: string): Promise<void> {
  await bus.publish(stopChannel(chatId), streamId);
}

/** A chat the reaper marked `interrupted`, with what its audience lookup needs. */
export type ReapedChat = {
  id: string;
  userId: string;
  scope: ChatRow["scope"];
  workspace: { id: string; ownerId: string };
};

/**
 * Clears `active_stream_id` and records `interrupted` on chats whose generation lease lapsed
 * (server crash or redeploy mid-run). A chat whose lease names another stream is a newer turn
 * that already superseded the dead one in the same statement. Returns the reaped chats.
 */
export async function reapGenerations(db: Database, kv: Kv): Promise<ReapedChat[]> {
  const running = await db
    .select({
      id: chats.id,
      streamId: chats.activeStreamId,
      userId: chats.userId,
      scope: chats.scope,
      workspace: { id: workspaces.id, ownerId: workspaces.ownerId },
    })
    .from(chats)
    .innerJoin(workspaces, eq(workspaces.id, chats.workspaceId))
    .where(isNotNull(chats.activeStreamId));
  const reaped: ReapedChat[] = [];
  for (const chat of running) {
    if (chat.streamId === null || (await readLease(kv, chat.id))?.streamId === chat.streamId) {
      continue;
    }
    const cleared = await db
      .update(chats)
      .set({ activeStreamId: null, interruption: "interrupted" })
      .where(and(eq(chats.id, chat.id), eq(chats.activeStreamId, chat.streamId)))
      .returning({ id: chats.id });
    if (cleared.length > 0) {
      reaped.push({
        id: chat.id,
        userId: chat.userId,
        scope: chat.scope,
        workspace: chat.workspace,
      });
    }
  }
  return reaped;
}
