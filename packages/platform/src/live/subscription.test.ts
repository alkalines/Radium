import { afterAll, beforeAll, expect, test } from "bun:test";

import { createBunPorts } from "../ports/bun";
import type { Ports } from "../ports/types";
import { testEnv, uniqueKey } from "../testkit/services";
import { appendToLog, type LiveTopic } from "./log";
import { SESSION_ENDED_CHANNEL } from "./sockets";
import { liveSubscription } from "./subscription";

let ports: Ports;

beforeAll(async () => {
  ports = await createBunPorts(testEnv);
});

afterAll(async () => {
  await ports.close();
});

function topic(): LiveTopic {
  return { name: uniqueKey("session-watch"), maxLen: 100, ttlMs: 60_000 };
}

/** A follow whose session id a test can flip between reads, as a deleted session would. */
function watchedFollow(target: LiveTopic, session: { id: string | null }, checkMs?: number) {
  return liveSubscription(ports, {
    topic: target,
    lastEventId: null,
    from: "start",
    signal: undefined,
    currentSessionId: async () => session.id,
    sessionCheckMs: checkMs,
    parse: (data) => data,
  });
}

test("the follow ends when the bus announces its session ended, not another session's", async () => {
  const target = topic();
  const session = { id: "session-a" };
  const follow = watchedFollow(target, session);

  const sync = await follow.next();
  expect(sync.value?.[1]).toMatchObject({ type: "sync", reset: false });

  await ports.bus.publish(SESSION_ENDED_CHANNEL, "session-b");
  await appendToLog(ports.kv, target, ["still-live"]);
  const entry = await follow.next();
  expect(entry.value?.[1]).toMatchObject({ type: "entry", data: "still-live" });

  await ports.bus.publish(SESSION_ENDED_CHANNEL, "session-a");
  const ended = await follow.next();
  expect(ended.done).toBe(true);
});

test("the follow ends when the periodic re-read finds the session gone", async () => {
  const target = topic();
  const session: { id: string | null } = { id: "session-a" };
  const follow = watchedFollow(target, session, 10);

  const sync = await follow.next();
  expect(sync.value?.[1]).toMatchObject({ type: "sync", reset: false });

  // No announcement (lost bus message, or expiry): only the re-read catches this.
  session.id = null;
  const ended = await follow.next();
  expect(ended.done).toBe(true);
});

test("a session already ended at subscribe yields nothing", async () => {
  const follow = watchedFollow(topic(), { id: null });

  const first = await follow.next();
  expect(first.done).toBe(true);
});
