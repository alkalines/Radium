import { expect, test } from "bun:test";
import { fetchChat } from "./chat-fetch";

test.each([
  ["POST", "Send (POST /api/chat)", "Failed to fetch"],
  ["GET", "Resume (GET /api/chat/:id/stream)", "NetworkError when attempting to fetch resource."],
])("%s network failure includes timing and a safe route", async (method, operation, message) => {
  const failure = await fetchChat(
    "/api/chat/private-id/stream",
    { method, body: "private prompt" },
    async () => {
      throw new TypeError(message);
    },
  ).catch((error: unknown) => error);
  if (!(failure instanceof TypeError)) throw new Error("Expected a disconnect");
  expect(failure.message).toContain(operation);
  expect(failure.message).toContain("No HTTP response received");
  expect(failure.message).toMatch(/\d{4}-\d\d-\d\dT.*Z after \d+ ms/);
  expect(failure.message).not.toContain("private");
});

test("a reply can deliver data before a browser network error", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([42]));
    },
    pull(controller) {
      controller.error(new TypeError("network error"));
    },
  });
  const response = await fetchChat(
    "/api/chat",
    { method: "POST" },
    async () => new Response(stream),
  );
  const reader = response.body?.getReader();
  expect((await reader?.read())?.value).toEqual(new Uint8Array([42]));
  await expect(reader?.read()).rejects.toThrow(
    "Connection lost while reading the reply (HTTP 200)",
  );
});

test("abort and HTTP errors pass through unchanged", async () => {
  const abort = new DOMException("Aborted", "AbortError");
  await expect(
    fetchChat("/api/chat", {}, async () => {
      throw abort;
    }),
  ).rejects.toBe(abort);
  const denied = new Response("Denied", { status: 403 });
  expect(await fetchChat("/api/chat", {}, async () => denied)).toBe(denied);
});

test("provider error events pass through and stopping cancels the source", async () => {
  const event = new TextEncoder().encode('data: {"type":"error","errorText":"network error"}\n\n');
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(event);
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = await fetchChat("/api/chat", {}, async () => new Response(stream));
  const reader = response.body?.getReader();
  expect((await reader?.read())?.value).toEqual(event);
  await reader?.cancel();
  expect(cancelled).toBe(true);
});
