import { expect, test } from "bun:test";

import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import { acquireGeneration } from "./generation";

/*
 * Lease-loss abort (`acquireGeneration`'s refresh tick) over a fake Kv: the touch script
 * answers `0` once the lease is no longer ours, and rejects while Valkey is unreachable. The
 * fake distinguishes the refresh (`args[1]` is the TTL) from the release delete (`"0"`).
 */
test("a refresh reporting lease loss aborts; a transport failure alone does not", async () => {
  const attempted = Promise.withResolvers<void>();
  let refreshes = 0;
  const kv: Kv = {
    async get() {
      return null;
    },
    async set() {
      return true;
    },
    async delete() {
      return 0;
    },
    async increment() {
      return 0;
    },
    async expire() {
      return true;
    },
    async eval(_script, _keys, args) {
      if (args[1] === "0") return 1;
      refreshes += 1;
      if (refreshes === 1) {
        attempted.resolve();
        throw new Error("Valkey unavailable");
      }
      return 0;
    },
    async command() {
      throw new Error("unused");
    },
  };
  const bus: Bus = {
    async publish() {},
    async subscribe() {
      return async () => {};
    },
  };

  const generation = await acquireGeneration(
    { kv, bus },
    "chat-1",
    { streamId: "stream-a", userId: "user-1" },
    { refreshMs: 1 },
  );
  expect(generation).not.toBeNull();

  // The first refresh failed in transit: no abort yet. The next successful refresh reports
  // `0` (the lease expired and was taken, or deleted), which must abort like a user stop.
  await attempted.promise;
  expect(generation!.signal.aborted).toBe(false);

  const aborted = Promise.withResolvers<void>();
  if (generation!.signal.aborted) aborted.resolve();
  else generation!.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
  await aborted.promise;
  expect(generation!.signal.aborted).toBe(true);
  expect(String(generation!.signal.reason)).toContain("lease lost");
  await generation!.release();
});
