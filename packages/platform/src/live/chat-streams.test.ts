import { afterAll, beforeAll, expect, test } from "bun:test";

import type { ServerEnv } from "../env";
import { createBunPorts } from "../ports/bun";
import { createEdgePorts } from "../ports/edge";
import { createNodePorts } from "../ports/node";
import type { Ports } from "../ports/types";
import { startFakeRestRedis, type FakeRestRedis } from "../testkit/fake-rest-redis";
import { testEnv, uniqueKey } from "../testkit/services";
import { createChatStreams } from "./chat-streams";

let bun: Ports;
let node: Ports;
let edge: Ports;
let fakeRedis: FakeRestRedis;

beforeAll(async () => {
  fakeRedis = await startFakeRestRedis(testEnv.VALKEY_URL ?? "redis://localhost:6379");
  const edgeEnv: ServerEnv = {
    ...testEnv,
    RADIUM_PORTS: "edge",
    REDIS_REST_URL: fakeRedis.url,
    REDIS_REST_TOKEN: fakeRedis.token,
    BLOBS_DRIVER: "s3",
    S3_ENDPOINT: "http://127.0.0.1:9000",
    S3_BUCKET: "radium-test",
    S3_ACCESS_KEY_ID: "radium-dev",
    S3_SECRET_ACCESS_KEY: "radium-dev-secret",
  };
  [bun, node, edge] = await Promise.all([
    createBunPorts(testEnv),
    createNodePorts(testEnv),
    createEdgePorts(edgeEnv),
  ]);
});

afterAll(async () => {
  await Promise.all([bun.close(), node.close(), edge.close()]);
  await fakeRedis.stop();
});

async function readAll(stream: ReadableStream<string>) {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

test("a second client resumes a running stream with the full replay, then sees it done", async () => {
  // Producer and resumer on different adapters, as two server processes would be.
  const producer = createChatStreams(bun);
  const resumer = createChatStreams(node);
  const streamId = uniqueKey("chat");

  let source!: ReadableStreamDefaultController<string>;
  const original = await producer.createNewResumableStream(
    streamId,
    () =>
      new ReadableStream<string>({
        start(controller) {
          source = controller;
          controller.enqueue("Hel");
          controller.enqueue("lo");
        },
      }),
  );
  const sender = readAll(original!);

  const resumed = await resumer.resumeExistingStream(streamId);
  if (!resumed) throw new Error("the running stream was not found");

  source.enqueue(", world");
  source.close();

  expect(await readAll(resumed)).toBe("Hello, world");
  expect(await sender).toBe("Hello, world");
  // Finished: nothing left to resume, which `GET /api/chat/:id/stream` answers with 204.
  expect(await resumer.resumeExistingStream(streamId)).toBeNull();
  expect(await resumer.hasExistingStream(streamId)).toBe("DONE");
});

test("an unknown stream is not resumable", async () => {
  expect(await createChatStreams(node).resumeExistingStream(uniqueKey("none"))).toBeUndefined();
});

test("a stream produced on the edge adapter resumes on the Node adapter, chunk for chunk", async () => {
  // The producer runs over HTTP Redis (edge kv/bus, payloads tagged for the SSE subscribe
  // stream); the resumer runs over TCP. Chat chunks carry newlines and commas, which is exactly
  // what the edge encoding exists for.
  const producer = createChatStreams(edge);
  const resumer = createChatStreams(node);
  const streamId = uniqueKey("chat-edge");

  let source!: ReadableStreamDefaultController<string>;
  const original = await producer.createNewResumableStream(
    streamId,
    () =>
      new ReadableStream<string>({
        start(controller) {
          source = controller;
          controller.enqueue("Hel, ");
          controller.enqueue("lo\n");
        },
      }),
  );
  const sender = readAll(original!);

  const resumed = await resumer.resumeExistingStream(streamId);
  if (!resumed) throw new Error("the running stream was not found");

  source.enqueue("world — ✓");
  source.close();

  expect(await readAll(resumed)).toBe("Hel, lo\nworld — ✓");
  expect(await sender).toBe("Hel, lo\nworld — ✓");
});
