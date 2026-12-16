import assert from "node:assert/strict";
import { test } from "bun:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createAnthropic } from "@ai-sdk/anthropic";

import type { RoutedProvider } from "../connector";
import type { genCallbackType } from "../pipeline";
import {
  AnthropicNonStreamingCompletion,
  AnthropicStreamCompletion,
  anthropicToModelMessages,
  anthropicToCanonical,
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
    assert.deepEqual(reasoning.providerOptions, {
      anthropic: { signature: "sig-1" },
      openrouter: {
        reasoning_details: [
          {
            format: "anthropic-claude-v1",
            type: "reasoning.text",
            text: "pondering",
            signature: "sig-1",
          },
        ],
      },
    });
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

test("signed and redacted thinking replay carries native and OpenRouter continuations", () => {
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "redacted-9" },
          { type: "thinking", thinking: "pondering", signature: "sig-9" },
          { type: "tool_use", id: "toolu_9", name: "lookup", input: {} },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "done" }],
      },
    ],
  });
  const messages = anthropicToModelMessages(request);
  const assistant = messages[1];
  assert.ok(assistant && Array.isArray(assistant.content));
  const [redacted, signed] = assistant.content;
  assert.deepEqual(redacted, {
    type: "reasoning",
    text: "",
    providerOptions: {
      anthropic: { redactedData: "redacted-9" },
      openrouter: {
        reasoning_details: [
          { format: "anthropic-claude-v1", type: "reasoning.encrypted", data: "redacted-9" },
        ],
      },
    },
  });
  assert.deepEqual(signed, {
    type: "reasoning",
    text: "pondering",
    providerOptions: {
      anthropic: { signature: "sig-9" },
      openrouter: {
        reasoning_details: [
          {
            format: "anthropic-claude-v1",
            type: "reasoning.text",
            text: "pondering",
            signature: "sig-9",
          },
        ],
      },
    },
  });
});

test("multimodal tool results preserve order with tagged SDK file parts", () => {
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_2", name: "shot", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_2",
            content: [
              { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
              { type: "text", text: "caption" },
              {
                type: "document",
                source: { type: "url", url: "https://example.com/report.pdf" },
                title: "Report",
              },
              {
                type: "image",
                source: { type: "base64", media_type: "image/jpeg", data: "abc" },
              },
            ],
          },
        ],
      },
    ],
  });
  const messages = anthropicToModelMessages(request);
  const tool = messages[2];
  assert.ok(tool && tool.role === "tool");
  if (tool.role === "tool") {
    const part = tool.content[0];
    assert.ok(part?.type === "tool-result");
    if (part?.type === "tool-result") {
      assert.deepEqual(part.output, {
        type: "content",
        value: [
          {
            type: "file",
            data: { type: "url", url: new URL("https://example.com/a.png") },
            mediaType: "image/png",
          },
          { type: "text", text: "caption" },
          {
            type: "file",
            data: { type: "url", url: new URL("https://example.com/report.pdf") },
            mediaType: "application/pdf",
            filename: "Report",
          },
          {
            type: "file",
            data: { type: "data", data: "abc" },
            mediaType: "image/jpeg",
          },
        ],
      });
    }
  }
});

test("unsupported file forms and error media tool results fail explicitly", () => {
  const base64Doc = Messages_RequestBody.parse({
    model: "m",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "abc" },
          },
        ],
      },
    ],
  });
  assert.throws(() => anthropicToModelMessages(base64Doc), /URL/);

  const fileImage = Messages_RequestBody.parse({
    model: "m",
    messages: [
      {
        role: "user",
        content: [{ type: "image", source: { type: "file", file_id: "file_1" } }],
      },
    ],
  });
  assert.throws(() => anthropicToModelMessages(fileImage), /file_id/);

  const errorMedia = Messages_RequestBody.parse({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_3", name: "shot", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_3",
            is_error: true,
            content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }],
          },
        ],
      },
    ],
  });
  assert.throws(() => anthropicToModelMessages(errorMedia), /Error tool results with media/);
});

test("canonical mapping carries output_config, effort, cache, strict tools and parallel control", () => {
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    cache_control: { type: "ephemeral", ttl: "1h" },
    output_config: {
      effort: "high",
      format: {
        type: "json_schema",
        name: "answer",
        strict: true,
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    },
    service_tier: "standard_only",
    tools: [
      {
        name: "lookup",
        strict: true,
        input_schema: { type: "object", properties: { n: { type: "number" } } },
      },
    ],
    tool_choice: { type: "auto", disable_parallel_tool_use: true },
  });
  const provider = fakeProvider([finish("stop")]);
  const canonical = anthropicToCanonical(request, provider);
  assert.equal(canonical.cacheControl?.ttl, "1h");
  assert.equal(canonical.explicitCaching, true);
  assert.equal(canonical.reasoningEffort, "high");
  assert.equal(canonical.serviceTier, "standard_only");
  assert.equal(canonical.parallelToolCalls, false);
  assert.deepEqual(canonical.responseFormat, {
    type: "json_schema",
    json_schema: {
      name: "answer",
      strict: true,
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
    },
  });
  const tools = canonical.buildTools();
  assert.equal(tools.lookup?.strict, true);
});

test("model_context_window_exceeded survives as its own stop reason", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "partial" },
    { type: "text-end", id: "t1" },
    finish("length", "model_context_window_exceeded"),
  ]);
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  const message = await AnthropicNonStreamingCompletion(request, provider, settle([]), "gen-ctx");
  assert.equal(message.stop_reason, "model_context_window_exceeded");
  assert.equal(message.stop_sequence, null);
});

test("OpenRouter encrypted anthropic reasoning becomes redacted thinking", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    {
      type: "reasoning-start",
      id: "r1",
      providerMetadata: {
        openrouter: {
          reasoning_details: [
            { type: "reasoning.encrypted", data: "redacted-router", format: "anthropic-claude-v1" },
          ],
        },
      },
    },
    { type: "reasoning-end", id: "r1" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "answer" },
    { type: "text-end", id: "t1" },
    finish("stop", "end_turn"),
  ]);
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  const message = await AnthropicNonStreamingCompletion(
    request,
    provider,
    settle([]),
    "gen-router",
  );
  assert.deepEqual(message.content[0], { type: "redacted_thinking", data: "redacted-router" });
  assert.deepEqual(message.content[1], { type: "text", text: "answer" });
});

test("native Anthropic SDK SSE signature_delta and stop_sequence survive translation", async () => {
  const captured: { body?: unknown } = {};
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":3,"cache_creation_input_tokens":2,"cache_creation":{"ephemeral_1h_input_tokens":2,"ephemeral_5m_input_tokens":0}}}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pondering"}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-native-1"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"answer"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"stop_sequence","stop_sequence":"END"},"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":3,"cache_creation_input_tokens":2}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
    "",
  ].join("\n\n");
  const stubFetch = async (_input: unknown, init?: { body?: unknown }) => {
    captured.body = JSON.parse(String(init?.body ?? "{}")) as unknown;
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  const provider = {
    info: { modelId: "claude-sonnet-4-5", npm: "@ai-sdk/anthropic", model: { max_output: 8192 } },
    connector: () =>
      createAnthropic({
        apiKey: "test",
        fetch: Object.assign(stubFetch, { preconnect: fetch.preconnect }),
      }).chat("claude-sonnet-4-5"),
  } as unknown as RoutedProvider;
  const request = Messages_RequestBody.parse({
    model: "claude-sonnet-4-5",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      {
        name: "lookup",
        strict: true,
        input_schema: { type: "object", properties: { n: { type: "number" } } },
      },
    ],
    tool_choice: { type: "auto", disable_parallel_tool_use: true },
    output_config: {
      effort: "high",
      format: {
        type: "json_schema",
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    },
    cache_control: { type: "ephemeral", ttl: "1h" },
  });
  const calls: unknown[] = [];
  const { stream, finalPayload } = await AnthropicStreamCompletion(
    request,
    provider,
    settle(calls as never),
    "gen-native-1",
    null,
    "claude-sonnet-4-5",
  );
  const text = await new Response(stream).text();
  assert.ok(text.includes('"signature":"sig-native-1"'), text);
  assert.ok(text.includes('"stop_sequence":"END"'), text);
  assert.ok(text.includes('"stop_reason":"stop_sequence"'), text);
  const final = finalPayload?.() as unknown as {
    model: string;
    stop_reason: string;
    stop_sequence: string | null;
    usage: {
      input_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    };
    content: { type: string; signature?: string }[];
  };
  assert.equal(final?.model, "claude-sonnet-4-5");
  assert.equal(final?.stop_reason, "stop_sequence");
  assert.equal(final?.stop_sequence, "END");
  assert.equal(final?.content[0]?.signature, "sig-native-1");
  assert.equal(final?.usage.input_tokens, 10);
  assert.equal(final?.usage.cache_read_input_tokens, 3);
  assert.equal(final?.usage.cache_creation_input_tokens, 2);
  const bodyText = JSON.stringify(captured.body);
  assert.ok(bodyText.includes("disable_parallel_tool_use"), bodyText);
  assert.ok(bodyText.includes('"strict":true'), bodyText);
  assert.ok(bodyText.includes("cache_control"), bodyText);
});

test("native Anthropic SDK SSE thinking and redacted blocks survive translation", async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pondering"}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-json-1"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"redacted-json-1"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"hi"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":5,"output_tokens":4,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
    "",
  ].join("\n\n");
  const stubFetch = async () =>
    new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  const provider = {
    info: { modelId: "claude-sonnet-4-5", npm: "@ai-sdk/anthropic", model: { max_output: 8192 } },
    connector: () =>
      createAnthropic({
        apiKey: "test",
        fetch: Object.assign(stubFetch, { preconnect: fetch.preconnect }),
      }).chat("claude-sonnet-4-5"),
  } as unknown as RoutedProvider;
  const request = Messages_RequestBody.parse({
    model: "claude-sonnet-4-5",
    messages: [{ role: "user", content: "hi" }],
  });
  const message = await AnthropicNonStreamingCompletion(
    request,
    provider,
    settle([]),
    "gen-native-2",
  );
  assert.deepEqual(message.content[0], {
    type: "thinking",
    thinking: "pondering",
    signature: "sig-json-1",
  });
  assert.deepEqual(message.content[1], { type: "redacted_thinking", data: "redacted-json-1" });
  assert.deepEqual(message.content[2], { type: "text", text: "hi" });
});

test("custom client tools are accepted and strict schema rejects unknown top-level controls", () => {
  const rejected = Messages_RequestBody.safeParse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    transforms: ["middle-out"],
  });
  assert.equal(rejected.success, false);

  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      {
        type: "custom",
        name: "lookup",
        input_schema: { type: "object", properties: { n: { type: "number" } } },
      },
    ],
  });
  const canonical = anthropicToCanonical(request, fakeProvider([finish("stop")]));
  assert.ok(canonical.buildTools().lookup);

  const serverTool = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "web_search_20250305", name: "web_search" }],
  });
  const refused = anthropicToCanonical(serverTool, fakeProvider([finish("stop")]));
  assert.throws(() => refused.buildTools(), /Server tool type/);
});

test("document context forwards, citations refuse, and non-image inline media is rejected", () => {
  const withContext = Messages_RequestBody.parse({
    model: "m",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "url", url: "https://example.com/report.pdf" },
            context: "quarterly filing",
            citations: { enabled: false },
          },
        ],
      },
    ],
  });
  const messages = anthropicToModelMessages(withContext);
  const user = messages[0];
  assert.ok(user && Array.isArray(user.content));
  const part = user.content[0];
  assert.ok(part?.type === "file");
  if (part?.type === "file") {
    assert.deepEqual(part.providerOptions, {
      anthropic: { context: "quarterly filing", citations: { enabled: false } },
      openrouter: { context: "quarterly filing", citations: { enabled: false } },
    });
  }

  const withCitations = Messages_RequestBody.parse({
    model: "m",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "url", url: "https://example.com/report.pdf" },
            citations: { enabled: true },
          },
        ],
      },
    ],
  });
  assert.throws(() => anthropicToModelMessages(withCitations), /citations/);

  const badImage = Messages_RequestBody.parse({
    model: "m",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "application/pdf", data: "abc" },
          },
        ],
      },
    ],
  });
  assert.throws(() => anthropicToModelMessages(badImage), /image media type/);
});

test("signature arriving on reasoning-start is emitted once in the stream", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    {
      type: "reasoning-start",
      id: "r1",
      providerMetadata: { anthropic: { signature: "sig-start-1" } },
    },
    { type: "reasoning-delta", id: "r1", delta: "pondering" },
    { type: "reasoning-end", id: "r1" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "answer" },
    { type: "text-end", id: "t1" },
    finish("stop", "end_turn"),
  ]);
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  const { stream } = await AnthropicStreamCompletion(
    request,
    provider,
    settle([]),
    "gen-start-sig",
  );
  const text = await new Response(stream).text();
  assert.equal(text.split("sig-start-1").length - 1, 1);
  assert.ok(text.includes('"type":"signature_delta"'), text);
});

test("encrypted-only reasoning streams as redacted thinking, never empty thinking", async () => {
  const metadata = {
    openrouter: {
      reasoning_details: [
        { type: "reasoning.encrypted", data: "enc-1", format: "openai-responses-v1" },
      ],
    },
  };
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r1", providerMetadata: metadata },
    { type: "reasoning-end", id: "r1", providerMetadata: metadata },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "answer" },
    { type: "text-end", id: "t1" },
    finish("stop", "end_turn"),
  ]);
  const request = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  const { stream } = await AnthropicStreamCompletion(request, provider, settle([]), "gen-enc");
  const text = await new Response(stream).text();
  assert.ok(text.includes('"type":"redacted_thinking"'), text);
  assert.ok(text.includes("enc-1"), text);
  assert.equal(text.includes('"type":"thinking"'), false, text);
});

test("duplicate tool names and orphan tool results are explicit errors", () => {
  const dup = Messages_RequestBody.parse({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      { name: "lookup", input_schema: { type: "object" } },
      { name: "lookup", input_schema: { type: "object" } },
    ],
  });
  assert.throws(
    () => anthropicToCanonical(dup, fakeProvider([finish("stop")])).buildTools(),
    /Duplicate tool name/,
  );
  const orphan = Messages_RequestBody.parse({
    model: "m",
    messages: [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x1", content: "done" }] },
    ],
  });
  assert.throws(() => anthropicToModelMessages(orphan), /no matching tool_use/);
  assert.equal(
    Messages_RequestBody.safeParse({ model: "m", messages: [{ role: "user", content: [] }] })
      .success,
    false,
  );
});
