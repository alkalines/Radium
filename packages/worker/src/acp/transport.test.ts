import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerClient } from "../client.js";
import type { WorkerControlConnection, WorkerNotice } from "../control.js";
import { serverAcpTransport } from "./transport.js";

afterEach(() => {
  vi.useRealTimers();
});

/** A control connection whose notices the test raises; the client serves scripted query results. */
function fixture() {
  const listeners = new Set<(notice: WorkerNotice) => void>();
  const control = {
    onNotice: (listener: (notice: WorkerNotice) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Pick<WorkerControlConnection, "onNotice">;
  const commands = vi.fn(async (): Promise<unknown[]> => []);
  const warmSessions = vi.fn(async (): Promise<unknown[]> => []);
  const client = {
    worker: {
      gatewayState: { query: vi.fn(async () => ({ access: "off", keyId: null })) },
      acp: {
        commands: { query: commands },
        warmSessions: { query: warmSessions },
      },
    },
  } as unknown as ServerClient;
  return {
    transport: serverAcpTransport(client, control),
    commands,
    warmSessions,
    notify: (notice: WorkerNotice) => {
      for (const listener of listeners) listener(notice);
    },
  };
}

const command = (id: string) => ({ id, kind: "prompt", chatId: "chat", createdAt: 1 });

describe("followed server state", () => {
  it("reads on subscribe, re-reads on its notice and emits only changed values", async () => {
    const { transport, commands, notify } = fixture();
    commands.mockResolvedValue([command("a")]);
    const received = vi.fn();
    const stop = transport.commands(received);
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
    expect(received).toHaveBeenLastCalledWith([command("a")]);

    // The same state read again (notice, `sync`) emits nothing.
    notify("acp-commands");
    notify("sync");
    await vi.waitFor(() => expect(commands).toHaveBeenCalledTimes(3));
    expect(received).toHaveBeenCalledTimes(1);

    commands.mockResolvedValue([command("a"), command("b")]);
    notify("acp-commands");
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(2));
    expect(received).toHaveBeenLastCalledWith([command("a"), command("b")]);

    // Another state's notice does not re-read this one.
    const reads = commands.mock.calls.length;
    notify("acp-warm");
    notify("tasks");
    await Promise.resolve();
    expect(commands).toHaveBeenCalledTimes(reads);

    stop();
    commands.mockResolvedValue([]);
    notify("acp-commands");
    await Promise.resolve();
    expect(commands).toHaveBeenCalledTimes(reads);
    expect(received).toHaveBeenCalledTimes(2);
  });

  it("follows each state through its own notice", async () => {
    const { transport, commands, warmSessions, notify } = fixture();
    const warm = vi.fn();
    transport.warmSessions(warm);
    transport.commands(() => undefined);
    await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(1));
    warmSessions.mockResolvedValue([{ chatId: "chat" }]);
    const reads = commands.mock.calls.length;
    notify("acp-warm");
    await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(2));
    expect(commands).toHaveBeenCalledTimes(reads);
  });

  it("delivers nothing for a failed read and recovers on the next notice", async () => {
    const { transport, commands, notify } = fixture();
    commands.mockRejectedValueOnce(new Error("offline"));
    const received = vi.fn();
    transport.commands(received);
    await vi.waitFor(() => expect(commands).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(received).not.toHaveBeenCalled();
    commands.mockResolvedValue([command("a")]);
    notify("sync");
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
  });

  it("reads once more when a notice arrives during a read, so no change is missed", async () => {
    const { transport, commands, notify } = fixture();
    const gate = Promise.withResolvers<unknown[]>();
    commands.mockReturnValueOnce(gate.promise);
    const received = vi.fn();
    transport.commands(received);
    await vi.waitFor(() => expect(commands).toHaveBeenCalledTimes(1));
    commands.mockResolvedValue([command("b")]);
    notify("acp-commands");
    notify("acp-commands");
    gate.resolve([command("a")]);
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(2));
    expect(commands).toHaveBeenCalledTimes(2);
    expect(received).toHaveBeenLastCalledWith([command("b")]);
  });

  it("re-reads on a poll in case a notice was lost", async () => {
    vi.useFakeTimers();
    const { transport, commands } = fixture();
    const received = vi.fn();
    const stop = transport.commands(received);
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toHaveBeenCalledTimes(1);
    commands.mockResolvedValue([command("a")]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(received).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(commands).toHaveBeenCalledTimes(2);
  });
});
