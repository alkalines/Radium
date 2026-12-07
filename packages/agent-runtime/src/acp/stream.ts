import { tracked, TRPCError } from "@trpc/server";
import {
  ACP_COLD_AFTER_MS,
  ACP_SUPERSEDED_EPOCH_MS,
  ACP_WARM_REFRESH_MS,
  ACP_WARM_SESSIONS_MAX,
  type AcpFrameWire,
} from "contracts/acp/contract";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { acpSessions } from "../db/schema/acp";
import { followLog } from "platform/live/follow";
import { appendToLog, LOG_OFFSET, type LiveTopic, topicKeys } from "platform/live/log";
import { type SessionGate, sessionGate } from "platform/live/subscription";
import type { Bus } from "platform/ports/bus";
import { defineScript, type Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { notifyWorkers } from "../workers/downlink";

/*
 * The ACP live layer (docs/deprecated/ACP/Transport.md "Warm and cold sessions"). Nothing here writes to
 * Postgres per frame:
 *
 * - Warmth is a per-Worker Valkey sorted set (chat → expiry). An open `acp.stream` subscription
 *   (and a prompt, whose sender is watching) keeps its chat warm; it goes cold
 *   `ACP_COLD_AFTER_MS` after the last viewer left, by expiry alone. A Worker holds at most
 *   `ACP_WARM_SESSIONS_MAX` warm chats. Warming notifies the Worker (`acp-warm`), which opens a
 *   new epoch with a snapshot.
 * - Frames of epoch E are the sequenced live-log topic `acp:<chat>:<E>`: the log's Lua append
 *   keeps the Worker's `seqFrom`/`seqTo` contract (exact retries skipped, conflicts and gaps
 *   refused). Starting an epoch closes the previous topic, which ends its followers, and leaves it
 *   `ACP_SUPERSEDED_EPOCH_MS` to expire. Cold topics expire with the cold window.
 * - Postgres keeps only `acp_sessions.epoch` and that epoch's capsule, written once per epoch.
 */

/** Frames kept per epoch; the Worker rolls over to a new epoch past 1 MiB, far below this. */
const EPOCH_MAX_FRAMES = 20_000;

/** The frames topic of one chat epoch. */
export function acpTopic(chatId: string, epoch: number, ttlMs = ACP_COLD_AFTER_MS): LiveTopic {
  return { name: `acp:${chatId}:${epoch}`, maxLen: EPOCH_MAX_FRAMES, ttlMs };
}

/** Bus channel announcing that a chat's epoch changed. */
function epochChannel(chatId: string) {
  return `acp:epoch:${chatId}`;
}

/** Sorted set of a Worker's warm chats, scored by expiry (Valkey clock, ms). */
function warmKey(workerId: string) {
  return `acp:warm:{${workerId}}`;
}

const VALKEY_NOW = `
local now = redis.call("TIME")
local ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
`;

/**
 * KEYS: warm set. ARGV: chat, ttlMs, max. Drops expired chats, then warms `chat` for `ttlMs`.
 * Returns 1 when the chat was cold, 0 when it was already warm, -1 when the Worker is full.
 */
const warmScript = defineScript(`${VALKEY_NOW}
local key, chat, ttl, max = KEYS[1], ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call("ZREMRANGEBYSCORE", key, "-inf", ms)
local existing = redis.call("ZSCORE", key, chat)
if not existing and redis.call("ZCARD", key) >= max then return -1 end
redis.call("ZADD", key, ms + ttl, chat)
redis.call("PEXPIRE", key, ttl)
if existing then return 0 end
return 1
`);

/** KEYS: warm set. ARGV: chat (optional). Warm chats, or whether `chat` is warm (1/0). */
const warmReadScript = defineScript(`${VALKEY_NOW}
local key = KEYS[1]
if ARGV[1] then
  local score = redis.call("ZSCORE", key, ARGV[1])
  if score and tonumber(score) > ms then return 1 end
  return 0
end
return redis.call("ZRANGEBYSCORE", key, "(" .. ms, "+inf", "LIMIT", 0, ${ACP_WARM_SESSIONS_MAX})
`);

/**
 * Keeps a chat warm on its Worker for the cold window from now, telling the Worker when the chat
 * was cold. Refuses (`PRECONDITION_FAILED`) a chat past the Worker's warm cap, so the Worker's
 * warm list is always complete.
 */
export async function warmChat(
  kv: Kv,
  session: { workerId: string; chatId: string },
): Promise<void> {
  const result = Number(
    await kv.eval(
      warmScript,
      [warmKey(session.workerId)],
      [session.chatId, String(ACP_COLD_AFTER_MS), String(ACP_WARM_SESSIONS_MAX)],
    ),
  );
  if (result === -1) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `This Worker already has ${ACP_WARM_SESSIONS_MAX} open agent Sessions. Close some tabs and try again in a few minutes.`,
    });
  }
  if (result === 1) await notifyWorkers(kv, [session.workerId], "acp-warm");
}

/** Whether a chat is warm on its Worker. */
export async function isWarm(kv: Kv, workerId: string, chatId: string): Promise<boolean> {
  return Number(await kv.eval(warmReadScript, [warmKey(workerId)], [chatId])) === 1;
}

/** A Worker's warm chats (at most `ACP_WARM_SESSIONS_MAX`). */
export async function warmChats(kv: Kv, workerId: string): Promise<string[]> {
  return (await kv.eval(warmReadScript, [warmKey(workerId)], [])) as string[];
}

/** What `appendFrames` tells the Worker: keep going, stop relaying, or open a new epoch. */
export type AppendOutcome = "ok" | "cold" | "restart";

/**
 * Appends a Worker's frames to the chat's current epoch. `cold`: nobody watches, stop relaying.
 * `restart`: the epoch is stale, closed, or the frames conflict with or skip past what was
 * appended; the Worker opens a new epoch with a snapshot.
 */
export async function appendFrames(
  deps: { db: Database; kv: Kv },
  workerId: string,
  input: { chatId: string; epoch: number; frames: AcpFrameWire[] },
): Promise<AppendOutcome> {
  const [session] = await deps.db
    .select({ epoch: acpSessions.epoch })
    .from(acpSessions)
    .where(and(eq(acpSessions.chatId, input.chatId), eq(acpSessions.workerId, workerId)));
  if (!session) throw new TRPCError({ code: "NOT_FOUND", message: "Agent Session not found." });
  if (!(await isWarm(deps.kv, workerId, input.chatId))) return "cold";
  if (session.epoch !== input.epoch) return "restart";

  const result = await appendToLog(
    deps.kv,
    acpTopic(input.chatId, input.epoch),
    input.frames.map((frame) => ({
      seqFrom: frame.seqFrom,
      seqTo: frame.seqTo,
      data: JSON.stringify(frame),
    })),
  );
  return result.status === "ok" ? "ok" : "restart";
}

/**
 * After an epoch switch committed: ends the previous epoch's followers, lets its frames expire
 * shortly, and wakes viewers waiting for the new epoch.
 */
export async function supersedeEpoch(
  ports: { kv: Kv; bus: Bus },
  chatId: string,
  previous: number,
): Promise<void> {
  if (previous > 0) {
    await appendToLog(ports.kv, acpTopic(chatId, previous, ACP_SUPERSEDED_EPOCH_MS), [], {
      close: true,
    });
  }
  await ports.bus.publish(epochChannel(chatId), "");
}

/**
 * `acp.stream` resume point: `<epoch>~<log offset>`, or `<epoch>~` before any frame of that epoch
 * (a resume then replays the epoch from its start).
 */
const STREAM_EVENT_ID = /^(\d{1,15})~(\d{1,20}-\d{1,20})?$/;

export const acpStreamInput = z.object({
  lastEventId: z.string().regex(STREAM_EVENT_ID).nullish(),
});

/**
 * What a viewer receives. `epoch`: follow a new epoch from sequence 0 (0 = the Worker has not
 * opened one yet). `frame`: one sealed frame of the current epoch. `reset`: frames of the current
 * epoch were lost (trimmed or expired); the viewer starts the epoch over from what follows.
 */
export type AcpStreamEvent =
  | { type: "epoch"; epoch: number }
  | { type: "frame"; frame: AcpFrameWire }
  | { type: "reset" };

/** How long a viewer waits for an epoch before re-reading it without a wake. */
const EPOCH_POLL_MS = 30_000;

/**
 * Serves one chat's frames to a viewer who was authorized for it: keeps the chat warm while open,
 * follows the current epoch from its start (or after `lastEventId`) and moves to each new epoch.
 * Ends when the client leaves, the socket closes (session lifecycle), or — when
 * `currentSessionId` is given, as on SSE — the authorizing session ends.
 */
export async function* acpStream(
  ports: { db: Database; kv: Kv; bus: Bus },
  input: {
    session: { chatId: string; workerId: string };
    lastEventId: string | null | undefined;
    signal: AbortSignal | undefined;
    /** Session behind the caller's credentials (`null` once ended); ends the stream when it ends. */
    currentSessionId?: () => Promise<string | null>;
    /** Re-read interval of the session watch; tests pass a short one. */
    sessionCheckMs?: number;
  },
) {
  const { session, signal } = input;
  await warmChat(ports.kv, session);

  const resume = input.lastEventId?.match(STREAM_EVENT_ID);
  let resumeEpoch = resume ? Number(resume[1]) : null;
  let resumeOffset = resume?.[2] ?? null;
  let currentEpoch = 0;

  let wake: (() => void) | null = null;
  let epochChanged = false;
  const unsubscribe = await ports.bus.subscribe(epochChannel(session.chatId), () => {
    epochChanged = true;
    wake?.();
  });
  // Warmth and the current topic's lifetime follow the viewer, not only the Worker's appends.
  const refresh = setInterval(() => {
    void warmChat(ports.kv, session)
      .then(async () => {
        if (currentEpoch === 0) return;
        const keys = topicKeys(acpTopic(session.chatId, currentEpoch));
        await ports.kv.expire(keys.log, ACP_COLD_AFTER_MS);
        await ports.kv.expire(keys.meta, ACP_COLD_AFTER_MS);
      })
      .catch(() => {
        // A full Worker or a Valkey hiccup: the stream goes on; the next refresh retries.
      });
  }, ACP_WARM_REFRESH_MS);

  // Armed with the session gate inside the `try` below, before the loop runs;
  // `waitForEpoch` reads it at call time.
  let gate: SessionGate | null = null;
  let effectiveSignal = signal;

  const waitForEpoch = async () => {
    if (epochChanged) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const onAbort = () => resolve();
    wake = resolve;
    const timer = setTimeout(resolve, EPOCH_POLL_MS);
    effectiveSignal?.addEventListener("abort", onAbort, { once: true });
    try {
      await promise;
    } finally {
      wake = null;
      clearTimeout(timer);
      effectiveSignal?.removeEventListener("abort", onAbort);
    }
  };

  try {
    gate = await sessionGate(ports.bus, signal, input.currentSessionId, input.sessionCheckMs);
    if (!gate) return;
    effectiveSignal = gate.signal;

    let announced: number | null = null;
    let followed: number | null = null;
    while (!effectiveSignal?.aborted) {
      epochChanged = false;
      const [row] = await ports.db
        .select({ epoch: acpSessions.epoch })
        .from(acpSessions)
        .where(eq(acpSessions.chatId, session.chatId));
      if (!row) return;
      currentEpoch = row.epoch;

      const resuming = resumeEpoch === currentEpoch;
      if (announced !== currentEpoch && !resuming) {
        yield tracked(`${currentEpoch}~`, { type: "epoch", epoch: currentEpoch } as AcpStreamEvent);
      }
      announced = currentEpoch;

      // No epoch yet (the Worker is offline, or warming just began), or this epoch's topic was
      // already followed to its close and the new epoch is not committed yet.
      if (currentEpoch === 0 || followed === currentEpoch) {
        await waitForEpoch();
        continue;
      }

      const after = resuming ? resumeOffset : null;
      resumeEpoch = null;
      resumeOffset = null;
      followed = currentEpoch;
      const events = followLog(ports, {
        topic: acpTopic(session.chatId, currentEpoch),
        after: after && LOG_OFFSET.test(after) ? after : null,
        from: "start",
        signal: effectiveSignal,
      });
      // The follower ends when the epoch's topic closes: a new epoch started.
      for await (const event of events) {
        const id = `${currentEpoch}~${event.id}`;
        if (event.type === "sync") {
          if (event.reset) yield tracked(id, { type: "reset" } as AcpStreamEvent);
          continue;
        }
        yield tracked(id, {
          type: "frame",
          frame: JSON.parse(event.data) as AcpFrameWire,
        } as AcpStreamEvent);
      }
    }
  } finally {
    clearInterval(refresh);
    await unsubscribe();
    await gate?.release();
  }
}
