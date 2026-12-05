import { afterAll, beforeAll, expect, test } from "bun:test";

import { createBunPorts } from "../ports/bun";
import { createNodePorts } from "../ports/node";
import type { Ports } from "../ports/types";
import { testEnv, uniqueKey } from "../testkit/services";
import { createChatStreams } from "./chat-streams";

let bun: Ports;
let node: Ports;

beforeAll(async () => {
  [bun, node] = await Promise.all([createBunPorts(testEnv), createNodePorts(testEnv)]);
});

afterAll(async () => {
  await Promise.all([bun.close(), node.close()]);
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
