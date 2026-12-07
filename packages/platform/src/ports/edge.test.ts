import { describe, expect, test } from "bun:test";

import { testEnv } from "../testkit/services";
import { createBus } from "./bus";
import { createEdgePorts, createRedisRestClient } from "./edge";

const config = { url: "https://redis.example", token: "secret-token" };

test("command posts one JSON array with bearer auth and resolves the result", async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  const client = createRedisRestClient({
    ...config,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return new Response(JSON.stringify({ result: "OK" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  expect(await client.command("SET", ["key", "value"])).toBe("OK");
  expect(seen).toHaveLength(1);
  expect(seen[0]?.url).toBe("https://redis.example");
  expect(seen[0]?.init?.method).toBe("POST");
  expect(new Headers(seen[0]?.init?.headers).get("authorization")).toBe("Bearer secret-token");
  expect(JSON.parse(String(seen[0]?.init?.body))).toEqual(["SET", "key", "value"]);
});

test("an error reply rejects with the server message, preserving NOSCRIPT for the kv fallback", async () => {
  const client = createRedisRestClient({
    ...config,
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: "NOSCRIPT No matching script. Please use EVAL." }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  await expect(client.command("EVALSHA", ["abc"])).rejects.toThrow("NOSCRIPT");
});

test("subscribe confirms on the subscribe line, delivers message payloads split across chunks, and aborts on unsubscribe", async () => {
  const encoder = new TextEncoder();
  let capturedSignal: AbortSignal | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const client = createRedisRestClient({
    ...config,
    fetchImpl: async (_url, init) => {
      capturedSignal = (init?.signal ?? undefined) as AbortSignal | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          controller = stream;
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  const delivered: string[] = [];
  const firstDelivery = Promise.withResolvers<void>();
  const subscribed = client.subscribe("chan", (message) => {
    delivered.push(message);
    firstDelivery.resolve();
  });
  // Chunk boundaries fall mid-line and mid-message on purpose.
  controller!.enqueue(encoder.encode("data: subscribe,chan,1\ndata: message,chan,hel"));
  await subscribed;
  controller!.enqueue(encoder.encode("lo, with commas\n"));
  await firstDelivery.promise;
  expect(delivered).toEqual(["hello, with commas"]);

  await client.unsubscribe("chan");
  expect(capturedSignal?.aborted).toBe(true);
});

test("bus publish tags payloads single-line on the wire and delivers newlines and unicode exactly", async () => {
  // An in-memory connection stands in for Valkey: whatever publish puts on the wire is handed
  // back to the subscriber verbatim, as every adapter's transport would.
  const wire: string[] = [];
  let deliverWire: ((message: string) => void) | undefined;
  const bus = createBus({
    publish: async (_channel, message) => {
      wire.push(message);
      deliverWire?.(message);
    },
    subscribe: async (_channel, deliver) => {
      deliverWire = deliver;
    },
    unsubscribe: async () => {},
  });

  const delivered: string[] = [];
  const firstDelivery = Promise.withResolvers<void>();
  await bus.subscribe("chan", (message) => {
    delivered.push(message);
    firstDelivery.resolve();
  });
  await bus.publish("chan", "line one\nline two — ✓");
  await firstDelivery.promise;

  expect(wire).toHaveLength(1);
  expect(wire[0]).not.toContain("\n");
  expect(wire[0]).not.toContain(",");
  expect(delivered).toEqual(["line one\nline two — ✓"]);
});

describe("edge adapter configuration", () => {
  test("refuses the fs blob driver", async () => {
    await expect(
      createEdgePorts({
        ...testEnv,
        RADIUM_PORTS: "edge",
        REDIS_REST_URL: config.url,
        REDIS_REST_TOKEN: "t",
      }),
    ).rejects.toThrow("BLOBS_DRIVER=s3");
  });

  test("refuses to run without HTTP Redis configuration", async () => {
    await expect(
      createEdgePorts({ ...testEnv, RADIUM_PORTS: "edge", BLOBS_DRIVER: "s3" }),
    ).rejects.toThrow("REDIS_REST_URL");
  });
});
