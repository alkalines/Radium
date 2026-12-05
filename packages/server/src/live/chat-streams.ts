import {
  createResumableStreamContext,
  type Publisher,
  type ResumableStreamContext,
  type Subscriber,
} from "resumable-stream/generic";

import type { Bus } from "../ports/bus";
import type { Kv } from "../ports/kv";

export type ChatStreams = ResumableStreamContext;

/**
 * The `resumable-stream` context behind chat generations (`POST /api/chat`, `GET
 * /api/chat/:id/stream`, T6.4), over the `kv` and `bus` ports instead of the library's own Redis
 * clients: one adapter for Bun and Node, no extra Valkey connections, and pub/sub multiplexed on
 * the process's single subscriber connection.
 *
 * The producer keeps the replay buffer in its own memory; a resumer on any process asks for it
 * over the bus. Keys live under `chat-stream:rs:` with the library's 24 h TTL.
 */
export function createChatStreams(ports: { kv: Kv; bus: Bus }): ChatStreams {
  const publisher: Publisher = {
    connect: async () => {},
    publish: (channel, message) => ports.bus.publish(channel, message),
    set: (key, value, options) =>
      ports.kv.set(key, value, options?.EX ? { ttlMs: options.EX * 1000 } : undefined),
    get: (key) => ports.kv.get(key),
    incr: (key) => ports.kv.increment(key),
  };

  // The library unsubscribes by channel only; it uses one listener per channel (a stream's
  // request channel, a resumer's chunk channel), so dropping every listener on it is exact.
  const listeners = new Map<string, (() => Promise<void>)[]>();
  const subscriber: Subscriber = {
    connect: async () => {},
    async subscribe(channel, callback) {
      const stop = await ports.bus.subscribe(channel, (message) => {
        // The library's callbacks are async; bus listeners must not reject unobserved.
        Promise.resolve(callback(message)).catch((error: unknown) => {
          console.error(`[chat-streams] ${channel} handler failed`, error);
        });
      });
      listeners.set(channel, [...(listeners.get(channel) ?? []), stop]);
    },
    async unsubscribe(channel) {
      const stops = listeners.get(channel) ?? [];
      listeners.delete(channel);
      await Promise.all(stops.map((stop) => stop()));
    },
  };

  return createResumableStreamContext({
    keyPrefix: "chat-stream",
    waitUntil: null,
    publisher,
    subscriber,
  });
}
