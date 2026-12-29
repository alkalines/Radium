import { afterEach, expect, test, vi } from "bun:test";

import { keepChatAlive } from "./keepalive";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fixture() {
  vi.useFakeTimers();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = Promise.withResolvers<unknown>();
  const reader = keepChatAlive(
    new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
      cancel: cancelled.resolve,
    }),
  ).getReader();
  return { source, reader, cancelled: cancelled.promise };
}

afterEach(() => {
  vi.useRealTimers();
});

async function advance(ms: number) {
  // Let the stream start its next pull before advancing the synchronous fake clock.
  await Promise.resolve();
  vi.advanceTimersByTime(ms);
}

test("a forty-second pause adds only comments between complete events", async () => {
  const { source, reader } = fixture();
  source.enqueue(encoder.encode("data: start\n"));
  expect(decoder.decode((await reader.read()).value)).toBe("data: start\n");
  await advance(10000);
  source.enqueue(encoder.encode("\n"));
  expect(decoder.decode((await reader.read()).value)).toBe("\n");
  for (let i = 0; i < 8; i++) {
    await advance(5000);
    expect(decoder.decode((await reader.read()).value)).toMatch(/^:[^\n]*\n\n$/);
  }
  source.enqueue(encoder.encode("data: dashboard\n\n"));
  source.close();
  expect(decoder.decode((await reader.read()).value)).toBe("data: dashboard\n\n");
  expect((await reader.read()).done).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("a slow reader does not accumulate comments ahead of the reply", async () => {
  const { source, reader } = fixture();
  await advance(40000);
  source.enqueue(encoder.encode("data: result\n\n"));
  expect(decoder.decode((await reader.read()).value)).toStartWith(":");
  expect(decoder.decode((await reader.read()).value)).toBe("data: result\n\n");
  await reader.cancel();
});

test("cancelling an idle reader releases its source and timer", async () => {
  const { reader, cancelled } = fixture();
  await advance(1000);
  await reader.cancel("left");
  expect(await cancelled).toBe("left");
  expect(vi.getTimerCount()).toBe(0);
});

test("upstream errors reach the reader and stop keepalives", async () => {
  const { source, reader } = fixture();
  const pending = reader.read();
  await advance(1000);
  source.error(new Error("upstream lost"));
  await expect(pending).rejects.toThrow("upstream lost");
  expect(vi.getTimerCount()).toBe(0);
});
