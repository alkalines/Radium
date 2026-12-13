import assert from "node:assert/strict";
import { test } from "bun:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";

import type { RoutedProvider } from "../connector";
import type { genCallbackType } from "../pipeline";
import {
  AnthropicNonStreamingCompletion,
  AnthropicStreamCompletion,
  anthropicToModelMessages,
} from "./translator";
import { Messages_RequestBody } from "./types";

const finish = (unified: string, raw = unified): LanguageModelV4StreamPart => ({
  type: "finish",
  finishReason: { unified: unified as never, raw },
  usage: {
    inputTokens: { total: 4, noCache: 4, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 3, text: 3, reasoning: undefined },
  },
});

function fakeProvider(parts: LanguageModelV4StreamPart[], captured?: { maxOutputTokens?: number }) {
  return {
    info: { modelId: "test", npm: "@ai-sdk/anthropic", model: { max_output: 4321 } },
    connector: () => ({
      specificationVersion: "v4" as const,
      provider: "test",
      modelId: "test",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("unused");
      },
      doStream: async (options: { maxOutputTokens?: number }) => {
        if (captured) captured.maxOutputTokens = options.maxOutputTokens;
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        };
      },
    }),
  } as unknown as RoutedProvider;
}

const settle =
  (calls: Array<Parameters<genCallbackType>[0]>) => async (gen: Parameters<genCallbackType>[0]) => {
    calls.push(gen);
  };

test("Messages request schema accepts valid bodies and rejects invalid ones with paths", () => {
  const valid = Messages_RequestBody.safeParse({
    model: "m",
    max_tokens: 16,
    system: "be brief",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { n: 1 } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "done" }],
      },
    ],
  });
  assert.equal(valid.success, true);

  assert.equal(Messages_RequestBody.safeParse({ model: "m" }).success, false);
  assert.equal(
    Messages_RequestBody.safeParse({ model: "m", messages: [], max_tokens: 16 }).success,
    false,
  );
  const unknownBlock = Messages_RequestBody.safeParse({
    model: "m",
    messages: [{ role: "user", content: [{ type: "server_tool_result" }] }],
  });
  assert.equal(unknownBlock.success, false);
});

test("tool results resolve their tool name and thinking signatures round-trip into canonical messages", () => {
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "pondering", signature: "sig-1" },
          { type: "tool_use", id: "toolu_1", name: "lookup", input: { n: 1 } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "found" }],
      },
    ],
  });
  const messages = anthropicToModelMessages(request);
  const assistant = messages[1];
  assert.ok(assistant);
  assert.equal(assistant.role, "assistant");
  assert.ok(Array.isArray(assistant.content));
  const [reasoning, toolCall] = assistant.content;
  assert.equal(reasoning?.type, "reasoning");
  if (reasoning?.type === "reasoning") {
    assert.equal(reasoning.text, "pondering");
    assert.deepEqual(reasoning.providerOptions, { anthropic: { signature: "sig-1" } });
  }
  assert.equal(toolCall?.type, "tool-call");

  const tool = messages[2];
  assert.ok(tool);
  assert.equal(tool.role, "tool");
  if (tool.role === "tool") {
    assert.equal(tool.content[0]?.type, "tool-result");
    if (tool.content[0]?.type === "tool-result") {
      assert.equal(tool.content[0].toolName, "lookup");
      assert.deepEqual(tool.content[0].output, { type: "text", value: "found" });
    }
  }
});

test("non-streaming Messages completion assembles text, tool use and thinking blocks", async () => {
  const calls: Array<Parameters<genCallbackType>[0]> = [];
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      {
        name: "lookup",
        description: "look up",
        input_schema: { type: "object", properties: { n: { type: "number" } } },
      },
    ],
  });
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "pondering" },
    {
      type: "reasoning-end",
      id: "r1",
      providerMetadata: { anthropic: { signature: "sig-9" } },
    },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "answer" },
    { type: "text-end", id: "t1" },
    { type: "tool-input-start", id: "call-1", toolName: "lookup" },
    { type: "tool-input-delta", id: "call-1", delta: '{"n":1}' },
    { type: "tool-input-end", id: "call-1" },
    { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: '{"n":1}' },
    finish("tool-calls", "tool_use"),
  ]);
  const message = await AnthropicNonStreamingCompletion(
    request,
    provider,
    settle(calls),
    "gen-test-1",
  );
  assert.equal(message.id, "msg_test-1");
  assert.equal(message.type, "message");
  assert.equal(message.role, "assistant");
  assert.equal(message.stop_reason, "tool_use");
  assert.deepEqual(message.usage, {
    input_tokens: 4,
    output_tokens: 3,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  });
  assert.deepEqual(message.content[0], {
    type: "thinking",
    thinking: "pondering",
    signature: "sig-9",
  });
  assert.deepEqual(message.content[1], { type: "text", text: "answer" });
  assert.deepEqual(message.content[2], {
    type: "tool_use",
    id: "call-1",
    name: "lookup",
    input: { n: 1 },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.usage.prompt_tokens, 4);
});

test("omitted max_tokens defaults to the routed offer's max_output", async () => {
  const captured: { maxOutputTokens?: number } = {};
  const parts: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "ok" },
    { type: "text-end", id: "t1" },
    finish("stop", "end_turn"),
  ];
  const provider = fakeProvider(parts, captured);
  const without = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  await AnthropicNonStreamingCompletion(without, provider, settle([]), "gen-a");
  assert.equal(captured.maxOutputTokens, 4321);

  const explicit = Messages_RequestBody.parse({
    model: "m",
    max_tokens: 99,
    messages: [{ role: "user", content: "hi" }],
  });
  await AnthropicNonStreamingCompletion(explicit, provider, settle([]), "gen-b");
  assert.equal(captured.maxOutputTokens, 99);
});

test("streaming Messages completion emits the named event sequence ending in message_stop", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "pondering" },
    {
      type: "reasoning-end",
      id: "r1",
      providerMetadata: { anthropic: { signature: "sig-2" } },
    },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "hello" },
    { type: "text-end", id: "t1" },
    finish("stop", "end_turn"),
  ]);
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  const calls: Array<Parameters<genCallbackType>[0]> = [];
  const { stream, finalPayload } = await AnthropicStreamCompletion(
    request,
    provider,
    settle(calls),
    "gen-stream-1",
  );
  const text = await new Response(stream).text();
  const events = text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const [eventLine, dataLine] = frame.split("\n");
      assert.ok(eventLine);
      assert.ok(dataLine);
      assert.ok(eventLine.startsWith("event: "));
      assert.ok(dataLine.startsWith("data: "));
      return {
        name: eventLine.slice("event: ".length),
        body: JSON.parse(dataLine.slice("data: ".length)) as { type: string },
      };
    });
  assert.deepEqual(
    events.map((event) => event.name),
    [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ],
  );
  assert.ok(events.every((event) => event.name === event.body.type));
  const final = finalPayload?.() as { content: Array<{ type: string }> } | undefined;
  assert.deepEqual(
    final?.content.map((block) => block.type),
    ["thinking", "text"],
  );
  assert.equal(calls.length, 1);
});
