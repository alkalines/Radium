import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createBunPorts } from "../ports/bun";
import { createNodePorts } from "../ports/node";
import type { Ports } from "../ports/types";
import { testEnv, uniqueKey } from "../testkit/services";
import { followLog, type FollowEvent } from "./follow";
import { appendToLog, type LiveTopic, readLog, topicKeys } from "./log";

const adapters = { bun: createBunPorts, node: createNodePorts };

function topic(maxLen = 50): LiveTopic {
  return { name: uniqueKey("log"), maxLen, ttlMs: 60_000 };
}

async function appendIds(ports: Ports, target: LiveTopic, values: string[]) {
  const ids: string[] = [];
  for (const value of values) {
    const result = await appendToLog(ports.kv, target, [value]);
    if (result.status !== "ok" || result.lastId === null) throw new Error("append failed");
    ids.push(result.lastId);
  }
  return ids;
}

for (const [name, create] of Object.entries(adapters)) {
  describe(`${name} live log`, () => {
    let ports: Ports;

    beforeAll(async () => {
      ports = await create(testEnv);
    });

    afterAll(async () => {
      await ports.close();
    });

    test("reads resume strictly after an offset", async () => {
      const target = topic();
      const ids = await appendIds(ports, target, ["a", "b", "c"]);

      const fromStart = await readLog(ports.kv, target, { after: null, from: "start", count: 10 });
      expect(fromStart.entries.map((entry) => entry.data)).toEqual(["a", "b", "c"]);
      expect(fromStart.gap).toBe(false);

      const resumed = await readLog(ports.kv, target, { after: ids[0]!, from: "end", count: 10 });
      expect(resumed.entries.map((entry) => entry.id)).toEqual(ids.slice(1));

      const fromEnd = await readLog(ports.kv, target, { after: null, from: "end", count: 10 });
      expect(fromEnd).toMatchObject({ offset: ids[2], entries: [], gap: false });
    });

    test("an append sets the topic's TTL", async () => {
      const target = topic();
      await appendIds(ports, target, ["a"]);

      const keys = topicKeys(target);
      for (const key of [keys.log, keys.meta]) {
        const ttl = Number(await ports.kv.command("PTTL", [key]));
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(target.ttlMs);
      }
    });

    test("sequenced retries are skipped, conflicts and gaps refused without appending", async () => {
      const target = topic();
      const frames = [
        { data: "f0", seqFrom: 0, seqTo: 0 },
        { data: "f1", seqFrom: 1, seqTo: 3 },
      ];

      expect(await appendToLog(ports.kv, target, frames)).toMatchObject({
        status: "ok",
        appended: 2,
      });
      // The producer did not see the ack and resends the same batch plus one new frame.
      expect(
        await appendToLog(ports.kv, target, [...frames, { data: "f4", seqFrom: 4, seqTo: 4 }]),
      ).toMatchObject({ status: "ok", appended: 1 });
      // An exact retry alone appends nothing.
      expect(await appendToLog(ports.kv, target, [frames[1]!])).toMatchObject({
        status: "ok",
        appended: 0,
      });

      expect(
        await appendToLog(ports.kv, target, [{ data: "other", seqFrom: 1, seqTo: 3 }]),
      ).toEqual({ status: "conflict" });
      expect(
        await appendToLog(ports.kv, target, [
          { data: "f5", seqFrom: 5, seqTo: 5 },
          { data: "f7", seqFrom: 7, seqTo: 7 },
        ]),
      ).toEqual({ status: "seq-gap", nextSeq: 6 });

      const page = await readLog(ports.kv, target, { after: null, from: "start", count: 10 });
      expect(page.entries.map((entry) => entry.data)).toEqual(["f0", "f1", "f4"]);
    });

    test("a closed topic refuses appends and reports closed", async () => {
      const target = topic();
      await appendToLog(ports.kv, target, ["last"], { close: true });

      expect(await appendToLog(ports.kv, target, ["late"])).toEqual({ status: "closed" });
      const page = await readLog(ports.kv, target, { after: null, from: "start", count: 10 });
      expect(page).toMatchObject({ closed: true, entries: [{ data: "last" }] });
    });

    test("a reader behind the length cap gets a gap and restarts at the oldest entry", async () => {
      const target = topic(3);
      const ids = await appendIds(ports, target, ["1", "2", "3", "4", "5"]);

      const behind = await readLog(ports.kv, target, { after: ids[0]!, from: "end", count: 10 });
      expect(behind.gap).toBe(true);
      expect(behind.entries.map((entry) => entry.data)).toEqual(["3", "4", "5"]);

      // The last trimmed entry is still a complete resume point.
      const atEdge = await readLog(ports.kv, target, { after: ids[1]!, from: "end", count: 10 });
      expect(atEdge.gap).toBe(false);
      expect(atEdge.entries.map((entry) => entry.data)).toEqual(["3", "4", "5"]);
    });

    test("an offset from an expired incarnation is a gap", async () => {
      const target: LiveTopic = { name: uniqueKey("expiring"), maxLen: 10, ttlMs: 20 };
      const [old] = await appendIds(ports, target, ["old"]);

      // Real expiry on Valkey's clock: the new incarnation's floor is taken from that clock, so
      // deleting the keys within the same millisecond would not reproduce it.
      const { meta } = topicKeys(target);
      while (Number(await ports.kv.command("EXISTS", [meta])) === 1) await Bun.sleep(5);

      await appendIds(ports, { ...target, ttlMs: 60_000 }, ["new"]);
      const stale = await readLog(ports.kv, target, { after: old!, from: "end", count: 10 });
      expect(stale.gap).toBe(true);
      expect(stale.entries.map((entry) => entry.data)).toEqual(["new"]);
    });

    test("a reader that started on a topic before its first append resumes without a gap", async () => {
      const target = topic();
      const empty = await readLog(ports.kv, target, { after: null, from: "end", count: 10 });
      await appendIds(ports, target, ["first"]);

      const resumed = await readLog(ports.kv, target, {
        after: empty.offset,
        from: "end",
        count: 10,
      });
      expect(resumed.gap).toBe(false);
      expect(resumed.entries.map((entry) => entry.data)).toEqual(["first"]);
    });

    test("a follower replays, tails woken appends and ends when the topic closes", async () => {
      const target = topic();
      const [first] = await appendIds(ports, target, ["before", "replayed"]);

      // A long poll: only the bus wake can deliver the tail in time.
      const follower = followLog(ports, {
        topic: target,
        after: first!,
        from: "end",
        pollMs: 60_000,
      });
      expect((await follower.next()).value).toMatchObject({ type: "sync", reset: false });
      expect((await follower.next()).value).toMatchObject({ type: "entry", data: "replayed" });

      const live = follower.next();
      await appendToLog(ports.kv, target, ["live"]);
      expect((await live).value).toMatchObject({ type: "entry", data: "live" });

      const final = follower.next();
      await appendToLog(ports.kv, target, ["final"], { close: true });
      expect((await final).value).toMatchObject({ type: "entry", data: "final" });
      expect((await follower.next()).done).toBe(true);
    });

    test("a follower reads past full pages on an already-closed topic", async () => {
      const target = topic();
      const [first] = await appendIds(ports, target, ["before", "a", "b", "c", "d", "e"]);
      await appendToLog(ports.kv, target, ["end"], { close: true });

      // batch=2 makes every page but the last full; the topic is closed before following
      // starts, so every page reports closed and must not end the follow early.
      const events: FollowEvent[] = [];
      for await (const event of followLog(ports, {
        topic: target,
        after: first!,
        from: "end",
        batch: 2,
        pollMs: 60_000,
      })) {
        events.push(event);
      }

      expect(events[0]).toMatchObject({ type: "sync", reset: false });
      expect(events.flatMap((event) => (event.type === "entry" ? [event.data] : []))).toEqual([
        "a",
        "b",
        "c",
        "d",
        "e",
        "end",
      ]);
    });

    test("aborting a waiting follower ends it", async () => {
      const abort = new AbortController();
      const follower = followLog(ports, {
        topic: topic(),
        after: null,
        from: "end",
        signal: abort.signal,
      });

      expect((await follower.next()).value).toMatchObject({ type: "sync", reset: false });
      const ended = follower.next();
      abort.abort();
      expect((await ended).done).toBe(true);
    });
  });
}

test("a follower on one adapter is woken by appends from the other", async () => {
  const bun = await createBunPorts(testEnv);
  const node = await createNodePorts(testEnv);
  const target = topic();

  try {
    const follower = followLog(bun, { topic: target, after: null, from: "end", pollMs: 60_000 });
    await follower.next();

    const next = follower.next();
    await appendToLog(node.kv, target, ["cross"]);
    expect((await next).value).toMatchObject({ type: "entry", data: "cross" });
    await follower.return();
  } finally {
    await Promise.all([bun.close(), node.close()]);
  }
});
