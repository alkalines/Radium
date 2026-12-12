import { describe, expect, test } from "bun:test";

import type { Bus } from "platform/ports/bus";
import type { OpenSocket } from "platform/trpc/ws-bridge";

import type { WorkerIssuer } from "./issuer";
import { createWorkerSockets } from "./sockets";

/** A socket double recording frames and closes; timers run on the real clock for tens of ms. */
class FakeSocket implements OpenSocket {
  readonly request = new Request("https://radium.example/api/ws");
  readonly sent: string[] = [];
  readonly closes: { code?: number; reason?: string }[] = [];
  private readonly closeListeners: (() => void)[] = [];

  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.emitClose();
  }
  once(event: "close", listener: () => void): unknown {
    if (event === "close") this.closeListeners.push(listener);
    return this;
  }
  emitClose(): void {
    for (const listener of this.closeListeners.splice(0)) listener();
  }
}

function fakeBus(revoked: { listener: ((message: string) => void) | undefined }): Bus {
  return {
    publish: async () => undefined,
    subscribe: async (_channel, listener) => {
      revoked.listener = listener;
      return async () => undefined;
    },
  };
}

function fakeIssuer(expiresAt: number): WorkerIssuer {
  return {
    origin: "https://radium.example",
    issue: async () => {
      throw new Error("unused");
    },
    verify: async () => ({
      workerId: "worker-1",
      keyId: "key-1",
      workspaceId: "workspace-1",
      identityEpoch: 1,
      expiresAt,
    }),
  };
}

/** One macrotask turn, so polling loops yield instead of spinning a microtask starvation. */
function nextMacrotask(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

/** Poll on macrotasks until `condition` holds or the short real-time deadline passes. */
async function until(condition: () => boolean, deadlineMs = 2_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met before deadline");
    await nextMacrotask();
  }
}

describe("worker sockets", () => {
  test("asks the client to rotate before expiry and still closes 4401 at expiry", async () => {
    const revoked: { listener: ((message: string) => void) | undefined } = { listener: undefined };
    const sockets = createWorkerSockets({
      bus: fakeBus(revoked),
      issuer: fakeIssuer(Date.now() + 120),
    });
    const socket = new FakeSocket();
    await sockets.track(socket, "token");

    // The token is already inside the rotation lead, so the reconnect request goes out at once…
    await until(() => socket.sent.length === 1);
    expect(JSON.parse(socket.sent[0] ?? "")).toEqual({ method: "reconnect" });
    expect(socket.closes).toEqual([]);

    // …and the hard close remains the fallback at expiry when no rotation completed.
    await until(() => socket.closes.length === 1);
    expect(socket.closes[0]).toEqual({ code: 4401, reason: "Token expired" });
  });

  test("revocation closes with 4401 and clears the rotation and expiry timers", async () => {
    const revoked: { listener: ((message: string) => void) | undefined } = { listener: undefined };
    const sockets = createWorkerSockets({
      bus: fakeBus(revoked),
      issuer: fakeIssuer(Date.now() + 90),
    });
    const socket = new FakeSocket();
    await sockets.track(socket, "token");
    // Rotation is due immediately for this token; revoke before any timer can matter is a race,
    // so instead observe the close and then confirm nothing further is ever sent or closed.
    revoked.listener?.("worker-1");
    expect(socket.closes).toEqual([{ code: 4401, reason: "Worker revoked" }]);
    socket.emitClose();

    // Wait out the original expiry on the real clock, polling macrotasks meanwhile.
    const deadline = Date.now() + 160;
    while (Date.now() < deadline) await nextMacrotask();
    expect(socket.closes).toEqual([{ code: 4401, reason: "Worker revoked" }]);
    expect(socket.sent).toEqual([]);
  });
});
