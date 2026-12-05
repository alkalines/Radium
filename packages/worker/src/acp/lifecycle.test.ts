import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCClientError } from "@trpc/client";
import { AcpLifecycle, acpPermanent } from "./lifecycle.js";
import { AcpRefusal } from "./signed.js";

const queues: AcpLifecycle[] = [];

function serverRefusal(httpStatus: number): TRPCClientError<never> {
  return new TRPCClientError("refused", {
    result: { error: { message: "refused", code: -32000, data: { code: "X", httpStatus } } },
  } as never);
}

afterEach(async () => {
  for (const queue of queues.splice(0)) await queue.close(0);
  vi.useRealTimers();
});

describe("permanent failures", () => {
  it("treats 4xx refusals and Worker refusals as permanent, everything else as retryable", () => {
    for (const status of [400, 403, 404, 409, 412])
      expect(acpPermanent(serverRefusal(status))).toBe(true);
    expect(acpPermanent(new AcpRefusal("ACP_FORBIDDEN"))).toBe(true);
    // Token refresh, timeout, throttling and server faults pass; so do non-tRPC failures.
    for (const status of [401, 408, 429, 499, 500, 503])
      expect(acpPermanent(serverRefusal(status))).toBe(false);
    expect(acpPermanent(new Error("socket closed"))).toBe(false);
  });
});

describe("durable ACP lifecycle delivery", () => {
  it("keeps failed effects in order while another chat progresses", async () => {
    vi.useFakeTimers();
    const queue = new AcpLifecycle();
    queues.push(queue);
    queue.setAvailable(true);
    const delivered: string[] = [];
    let online = false;
    const first = queue.run("chat-a", async () => {
      if (!online) throw new Error("offline");
      delivered.push("running");
    });
    const second = queue.run("chat-a", async () => {
      delivered.push("finished");
    });
    await queue.run("chat-b", async () => {
      delivered.push("other-chat");
    });
    expect(delivered).toEqual(["other-chat"]);
    online = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([first, second]);
    expect(delivered).toEqual(["other-chat", "running", "finished"]);
  });
  it("does not deliver while control is unavailable and rejects permanent authorization errors", async () => {
    vi.useFakeTimers();
    const queue = new AcpLifecycle();
    queues.push(queue);
    const delivered: string[] = [];
    const work = queue.run("chat", async () => {
      delivered.push("receipt");
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered).toEqual([]);
    queue.setAvailable(true);
    await vi.advanceTimersByTimeAsync(100);
    await work;
    expect(delivered).toEqual(["receipt"]);
    await expect(
      queue.run("chat", async () => {
        throw serverRefusal(403);
      }),
    ).rejects.toBeInstanceOf(TRPCClientError);
    await queue.run("chat", async () => {
      delivered.push("later");
    });
    expect(delivered).toEqual(["receipt", "later"]);
  });

  it("bounds shutdown even when a mutation never acknowledges its result", async () => {
    vi.useFakeTimers();
    const queue = new AcpLifecycle();
    queues.push(queue);
    queue.setAvailable(true);
    const stalled = Promise.withResolvers<void>();
    const work = queue.run("chat", () => stalled.promise);
    const rejected = expect(work).rejects.toThrow("ACP host stopped");
    await vi.advanceTimersByTimeAsync(0);
    const closing = queue.close(100);
    await vi.advanceTimersByTimeAsync(100);
    await closing;
    await rejected;
  });
});
