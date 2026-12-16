import assert from "node:assert/strict";
import { test } from "bun:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createOpenAI } from "@ai-sdk/openai";

import type { RoutedProvider } from "../connector";
import type { PipelineCompletionContext, genCallbackType } from "../pipeline";
import type { UpstreamFailure } from "../routing/failures";
import {
  ResponsesNonStreamingCompletion,
  ResponsesStreamCompletion,
  createResponsesCompletion,
  responsesToModelMessages,
  responsesToCanonical,
} from "./translator";
import { Responses_RequestBody } from "./types";

const finish = (unified: string, raw = unified): LanguageModelV4StreamPart => ({
  type: "finish",
  finishReason: { unified: unified as never, raw },
  usage: {
    inputTokens: { total: 4, noCache: 4, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 3, text: 3, reasoning: undefined },
  },
});

function fakeProvider(parts: LanguageModelV4StreamPart[]) {
  return {
    info: { modelId: "test", npm: "@ai-sdk/openai" },
    connector: () => ({
      specificationVersion: "v4" as const,
      provider: "test",
      modelId: "test",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("unused");
      },
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      }),
    }),
  } as unknown as RoutedProvider;
}

type Settled = Parameters<genCallbackType>[0];

function recordingSettle(calls: Settled[]): genCallbackType {
  return async (gen) => {
    calls.push(gen);
  };
}

test("Responses request schema accepts valid bodies and rejects invalid ones", () => {
  assert.equal(
    Responses_RequestBody.safeParse({
      model: "m",
      input: "hi",
      instructions: "be brief",
      tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
    }).success,
    true,
  );
  assert.equal(Responses_RequestBody.safeParse({ model: "m" }).success, false);
  assert.equal(
    Responses_RequestBody.safeParse({ model: "m", input: [{ type: "nope" }] }).success,
    false,
  );
});

test("input items convert to canonical messages (reasoning, function calls and results)", () => {
  const request = Responses_RequestBody.parse({
    model: "m",
    instructions: "be brief",
    input: [
      { role: "user", content: [{ type: "input_text", text: "hi" }] },
      {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "cipher",
        summary: [{ type: "summary_text", text: "pondering" }],
      },
      { type: "function_call", call_id: "call-1", name: "lookup", arguments: '{"n":1}' },
      { type: "function_call_output", call_id: "call-1", output: "found" },
    ],
  });
  const messages = responsesToModelMessages(request);
  assert.deepEqual(messages[0], { role: "system", content: "be brief" });
  assert.deepEqual(messages[1], {
    role: "user",
    content: [{ type: "text", text: "hi" }],
  });
  const assistant = messages[2];
  assert.ok(assistant);
  assert.equal(assistant.role, "assistant");
  assert.ok(Array.isArray(assistant.content));
  const [reasoning, toolCall] = assistant.content;
  assert.equal(reasoning?.type, "reasoning");
  if (reasoning?.type === "reasoning") {
    assert.equal(reasoning.text, "pondering");
    assert.deepEqual(reasoning.providerOptions?.openai, {
      itemId: "rs_1",
      reasoningEncryptedContent: "cipher",
    });
    const details = reasoning.providerOptions?.openrouter?.reasoning_details;
    assert.equal(Array.isArray(details) ? details.length : 0, 1);
  }
  assert.equal(toolCall?.type, "tool-call");
  if (toolCall?.type === "tool-call") assert.deepEqual(toolCall.input, { n: 1 });

  const tool = messages[3];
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

test("non-streaming Responses completion returns typed output items including function_call", async () => {
  const calls: Settled[] = [];
  const request = Responses_RequestBody.parse({
    model: "m",
    input: "hi",
    tools: [
      {
        type: "function",
        name: "lookup",
        parameters: { type: "object", properties: { n: { type: "number" } } },
      },
    ],
  });
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "pondering" },
    { type: "reasoning-end", id: "r1" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "answer" },
    { type: "text-end", id: "t1" },
    { type: "tool-input-start", id: "call-1", toolName: "lookup" },
    { type: "tool-input-delta", id: "call-1", delta: '{"n":1}' },
    { type: "tool-input-end", id: "call-1" },
    { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: '{"n":1}' },
    finish("tool-calls"),
  ]);
  const response = await ResponsesNonStreamingCompletion(
    request,
    provider,
    recordingSettle(calls),
    "gen-test-1",
  );
  assert.equal(response.id, "resp_test-1");
  assert.equal(response.object, "response");
  assert.equal(response.status, "completed");
  assert.deepEqual(response.usage, {
    input_tokens: 4,
    output_tokens: 3,
    total_tokens: 7,
    input_tokens_details: { cached_tokens: undefined },
    output_tokens_details: { reasoning_tokens: undefined },
  });
  assert.deepEqual(
    response.output.map((item) => item.type),
    ["reasoning", "message", "function_call"],
  );
  const [reasoning, message, call] = response.output;
  assert.equal(reasoning?.type, "reasoning");
  if (reasoning?.type === "reasoning") {
    assert.deepEqual(reasoning.summary, [{ type: "summary_text", text: "pondering" }]);
  }
  assert.equal(message?.type, "message");
  if (message?.type === "message") {
    const part = message.content[0];
    assert.equal(part?.type, "output_text");
    if (part?.type === "output_text") assert.equal(part.text, "answer");
  }
  assert.equal(call?.type, "function_call");
  if (call?.type === "function_call") {
    assert.equal(call.call_id, "call-1");
    assert.equal(call.name, "lookup");
    assert.equal(call.arguments, '{"n":1}');
  }
  assert.equal(calls.length, 1);
});

test("streaming Responses completion emits typed events ending in response.completed", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "hello" },
    { type: "text-end", id: "t1" },
    finish("stop"),
  ]);
  const request = Responses_RequestBody.parse({ model: "m", input: "hi", stream: true });
  const { stream, finalPayload } = await ResponsesStreamCompletion(
    request,
    provider,
    recordingSettle([]),
    "gen-stream-1",
  );
  const text = await new Response(stream).text();
  const names = text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      assert.ok(dataLine);
      const parsed: unknown = JSON.parse(dataLine.slice("data: ".length));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !("type" in parsed) ||
        typeof parsed.type !== "string"
      ) {
        throw new Error("bad event frame");
      }
      return parsed.type;
    });
  assert.deepEqual(names, [
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.done",
    "response.content_part.done",
    "response.output_item.done",
    "response.completed",
  ]);
  const final = finalPayload?.() as { status: string } | undefined;
  assert.ok(final);
  assert.equal(final.status, "completed");
});

test("previous_response_id, store and background are refused explicitly before routing", async () => {
  const context = {} as PipelineCompletionContext;
  for (const refusedInput of [
    { previous_response_id: "resp_1" },
    { store: true },
    { background: true },
  ]) {
    const request = Responses_RequestBody.parse({
      model: "m",
      input: "hi",
      ...refusedInput,
    });
    const response = await createResponsesCompletion(request, context);
    assert.equal(response.status, 400);
    const field = Object.keys(refusedInput)[0];
    const body = (await response.json()) as { error: { message: string; code: number } };
    assert.ok(body.error.message.includes(field ?? ""), body.error.message);
    assert.equal(body.error.code, 400);
  }
});

type ParsedEvent = {
  type: string;
  sequence_number?: number;
  summary_index?: number;
  response?: {
    status: string;
    incomplete_details: { reason: string } | null;
    error: unknown;
    output: Array<{
      type: string;
      status: string;
      content?: Array<{ text?: string }>;
      encrypted_content?: string;
    }>;
  };
  item?: { type: string; status: string };
};

function parseEvents(text: string): ParsedEvent[] {
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const line = frame.split("\n").find((entry) => entry.startsWith("data: "));
      assert.ok(line);
      return JSON.parse(line.slice("data: ".length)) as ParsedEvent;
    });
}

test("truncated stream ends in a sequenced response.incomplete preserving partial output", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "partial" },
    { type: "text-end", id: "t1" },
    finish("length"),
  ]);
  const request = Responses_RequestBody.parse({ model: "m", input: "hi", stream: true });
  const { stream, finalPayload } = await ResponsesStreamCompletion(
    request,
    provider,
    recordingSettle([]),
    "gen-trunc-1",
  );
  const events = parseEvents(await new Response(stream).text());
  assert.deepEqual(
    events.map((event) => event.sequence_number),
    events.map((_, index) => index),
  );
  const last = events[events.length - 1];
  assert.equal(last?.type, "response.incomplete");
  assert.equal(last?.response?.status, "incomplete");
  assert.deepEqual(last?.response?.incomplete_details, { reason: "max_output_tokens" });
  assert.equal(last?.response?.output[0]?.status, "incomplete");
  assert.equal(last?.response?.output[0]?.content?.[0]?.text, "partial");
  const final = finalPayload?.() as { status: string } | undefined;
  assert.equal(final?.status, "incomplete");
});

test("content-filter finishes incomplete with its reason, preserving output", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "kept" },
    { type: "text-end", id: "t1" },
    finish("content-filter"),
  ]);
  const request = Responses_RequestBody.parse({ model: "m", input: "hi" });
  const response = await ResponsesNonStreamingCompletion(
    request,
    provider,
    recordingSettle([]),
    "gen-filter-1",
  );
  assert.equal(response.status, "incomplete");
  assert.deepEqual(response.incomplete_details, { reason: "content_filter" });
  const message = response.output[0];
  assert.equal(message?.type, "message");
  assert.equal(message?.status, "incomplete");
  if (message?.type === "message" && message.content[0]?.type === "output_text") {
    assert.equal(message.content[0].text, "kept");
  }
});

test("error finish returns a failed response preserving partial output", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "kept" },
    { type: "text-end", id: "t1" },
    finish("error"),
  ]);
  const request = Responses_RequestBody.parse({ model: "m", input: "hi" });
  const response = await ResponsesNonStreamingCompletion(
    request,
    provider,
    recordingSettle([]),
    "gen-failed-1",
  );
  assert.equal(response.status, "failed");
  assert.ok(response.error);
  const message = response.output[0];
  assert.equal(message?.type, "message");
  if (message?.type === "message" && message.content[0]?.type === "output_text") {
    assert.equal(message.content[0].text, "kept");
  }
});

test("late stream failure frames response.failed (partial) then a sequenced error event", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "hi" },
    { type: "error", error: new Error("boom") },
  ]);
  const request = Responses_RequestBody.parse({ model: "m", input: "hi", stream: true });
  const { stream, errorFrame } = await ResponsesStreamCompletion(
    request,
    provider,
    recordingSettle([]),
    "gen-late-1",
  );
  assert.ok(errorFrame);
  const reader = stream.getReader();
  const events: ParsedEvent[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      events.push(...parseEvents(next.value));
    }
  } catch {
    // The translator stream errors after committing output; errorFrame frames the failure.
  }
  assert.deepEqual(
    events.map((event) => event.sequence_number),
    events.map((_, index) => index),
  );
  const failure = {
    kind: "http",
    status: 502,
    message: "boom",
    outputStarted: true,
  } as UpstreamFailure;
  const frames = parseEvents(errorFrame(failure));
  assert.equal(frames.length, 2);
  assert.equal(frames[0]?.type, "response.failed");
  assert.equal(frames[0]?.sequence_number, events.length);
  assert.equal(frames[0]?.response?.status, "failed");
  assert.equal(frames[0]?.response?.output[0]?.content?.[0]?.text, "hi");
  assert.equal(frames[0]?.response?.output[0]?.status, "incomplete");
  assert.equal(frames[1]?.type, "error");
  assert.equal(frames[1]?.sequence_number, events.length + 1);
});

test("array tool output, URL files and compaction items convert in order", () => {
  const request = Responses_RequestBody.parse({
    model: "m",
    input: [
      {
        role: "user",
        content: [
          { type: "input_file", file_url: "https://example.com/doc.pdf", filename: "doc.pdf" },
          { type: "input_text", text: "read" },
        ],
      },
      { type: "compaction", id: "cmp_1", encrypted_content: "ccipher" },
      { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "c1",
        output: [
          { type: "input_text", text: "found" },
          { type: "input_image", image_url: "https://example.com/a.png" },
        ],
      },
    ],
  });
  const messages = responsesToModelMessages(request);
  const user = messages[0];
  assert.ok(user);
  assert.equal(user.role, "user");
  assert.ok(Array.isArray(user.content));
  const filePart = user.content[0];
  assert.equal(filePart?.type, "file");
  if (filePart?.type === "file") {
    assert.equal(filePart.mediaType, "application/pdf");
    const url = filePart.data as URL;
    assert.equal(url.href, "https://example.com/doc.pdf");
  }
  const assistant = messages[1];
  assert.ok(assistant);
  assert.ok(JSON.stringify(assistant).includes('"kind":"openai.compaction"'));
  assert.ok(JSON.stringify(assistant).includes('"encryptedContent":"ccipher"'));
  const tool = messages[2];
  assert.ok(tool);
  assert.equal(tool.role, "tool");
  if (tool.role === "tool") {
    const result = tool.content[0];
    assert.equal(result?.type, "tool-result");
    if (result?.type === "tool-result" && result.output.type === "content") {
      assert.deepEqual(result.output.value[0], { type: "text", text: "found" });
      const second = result.output.value[1];
      assert.equal(second?.type, "file");
      if (second?.type === "file" && second.data.type === "url") {
        assert.equal(second.data.url.href, "https://example.com/a.png");
        assert.equal(second.mediaType, "image/png");
      }
    }
  }
  assert.throws(
    () =>
      responsesToModelMessages(
        Responses_RequestBody.parse({
          model: "m",
          input: [
            {
              role: "user",
              content: [{ type: "input_file", file_data: "data:application/pdf;base64,JVBERi0=" }],
            },
          ],
        }),
      ),
    /file_url/,
  );
});

test("canonical mapping carries reasoning, verbosity, cache, routing and compaction options", () => {
  const provider = fakeProvider([]);
  const request = Responses_RequestBody.parse({
    model: "m",
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } },
        ],
      },
      { type: "compaction_trigger" },
    ],
    reasoning: {
      effort: "high",
      summary: "detailed",
      max_tokens: 500,
      enabled: true,
      exclude: true,
    },
    text: { verbosity: "low" },
    include: ["reasoning.encrypted_content"],
    context_management: [{ type: "compaction", compact_threshold: 1000 }],
    min_p: 0.1,
  });
  const canonical = responsesToCanonical(request, provider);
  assert.equal(canonical.reasoningSummary, "detailed");
  assert.equal(canonical.textVerbosity, "low");
  assert.deepEqual(canonical.reasoning, {
    effort: "high",
    enabled: true,
    max_tokens: 500,
    exclude: true,
  });
  assert.equal(canonical.cacheControl, undefined);
  assert.equal(canonical.explicitCaching, true);
  assert.equal(canonical.minP, 0.1);
  assert.deepEqual(canonical.openaiOptions?.contextManagement, [
    { type: "compaction", compactThreshold: 1000 },
  ]);
  assert.equal(canonical.openaiOptions?.compactionTrigger, true);
  assert.deepEqual(canonical.openaiOptions?.include, ["reasoning.encrypted_content"]);
  const unsupported = Responses_RequestBody.parse({
    model: "m",
    input: "hi",
    include: ["message.output_text.logprobs"],
  });
  assert.throws(() => responsesToCanonical(unsupported, provider), /Unsupported include/);
});

test("encrypted reasoning is emitted only when included, and compaction output is typed", async () => {
  const reasoningParts = (): LanguageModelV4StreamPart[] => [
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "pondering" },
    {
      type: "reasoning-end",
      id: "r1",
      providerMetadata: { openai: { itemId: "r1", reasoningEncryptedContent: "cipher" } },
    },
    finish("stop"),
  ];
  const plain = await ResponsesNonStreamingCompletion(
    Responses_RequestBody.parse({ model: "m", input: "hi" }),
    fakeProvider(reasoningParts()),
    recordingSettle([]),
    "gen-enc-1",
  );
  const plainReasoning = plain.output[0];
  assert.equal(plainReasoning?.type, "reasoning");
  if (plainReasoning?.type === "reasoning") {
    assert.equal(plainReasoning.encrypted_content, undefined);
  }
  const included = await ResponsesNonStreamingCompletion(
    Responses_RequestBody.parse({
      model: "m",
      input: "hi",
      include: ["reasoning.encrypted_content"],
    }),
    fakeProvider(reasoningParts()),
    recordingSettle([]),
    "gen-enc-2",
  );
  const includedReasoning = included.output[0];
  assert.equal(includedReasoning?.type, "reasoning");
  if (includedReasoning?.type === "reasoning") {
    assert.equal(includedReasoning.encrypted_content, "cipher");
  }
  const compacted = await ResponsesNonStreamingCompletion(
    Responses_RequestBody.parse({ model: "m", input: "hi" }),
    fakeProvider([
      { type: "stream-start", warnings: [] },
      {
        type: "custom",
        kind: "openai.compaction",
        providerMetadata: {
          openai: { type: "compaction", itemId: "cmp_9", encryptedContent: "outcipher" },
        },
      },
      finish("stop"),
    ]),
    recordingSettle([]),
    "gen-cmp-1",
  );
  const compaction = compacted.output[0];
  assert.equal(compaction?.type, "compaction");
  if (compaction?.type === "compaction") {
    assert.equal(compaction.id, "cmp_9");
    assert.equal(compaction.encrypted_content, "outcipher");
  }
});

test("non-streaming response echoes configuration, tools and metadata", async () => {
  const request = Responses_RequestBody.parse({
    model: "m",
    input: "hi",
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
    metadata: { trace: "t1" },
    reasoning: { effort: "low", summary: "auto" },
    text: { verbosity: "medium", format: { type: "text" } },
    service_tier: "auto",
    temperature: 0.5,
  });
  const response = await ResponsesNonStreamingCompletion(
    request,
    fakeProvider([
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "hi" },
      { type: "text-end", id: "t1" },
      finish("stop"),
    ]),
    recordingSettle([]),
    "gen-echo-1",
  );
  assert.deepEqual(response.tools, request.tools);
  assert.deepEqual(response.metadata, { trace: "t1" });
  assert.equal(response.reasoning?.effort, "low");
  assert.equal(response.reasoning?.summary, "auto");
  assert.equal(response.text?.verbosity, "medium");
  assert.equal(response.service_tier, "auto");
  assert.equal(response.temperature, 0.5);
});

test("native OpenAI wire carries compaction replay, include, verbosity and reasoning summary", async () => {
  const responseObject = {
    id: "resp_native",
    object: "response",
    created_at: 0,
    model: "gpt-5",
    status: "completed",
    output: [],
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
  };
  const messageItem = {
    id: "msg_1",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "hi", annotations: [] }],
  };
  const chunks = [
    {
      type: "response.created",
      sequence_number: 0,
      response: { ...responseObject, status: "in_progress" },
    },
    {
      type: "response.output_item.added",
      sequence_number: 1,
      output_index: 0,
      item: { ...messageItem, status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      sequence_number: 2,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      sequence_number: 3,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "hi",
    },
    {
      type: "response.output_text.done",
      sequence_number: 4,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      text: "hi",
    },
    {
      type: "response.content_part.done",
      sequence_number: 5,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "hi", annotations: [] },
    },
    { type: "response.output_item.done", sequence_number: 6, output_index: 0, item: messageItem },
    {
      type: "response.completed",
      sequence_number: 7,
      response: { ...responseObject, output: [messageItem] },
    },
  ];
  const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  let captured: Record<string, unknown> | undefined;
  const stubFetch = async (_input: string | Request | URL, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  };
  const openai = createOpenAI({
    apiKey: "test",
    fetch: Object.assign(stubFetch, { preconnect: fetch.preconnect }),
  });
  const provider = {
    info: { modelId: "gpt-5", npm: "@ai-sdk/openai" },
    connector: () => openai("gpt-5"),
  } as unknown as RoutedProvider;
  const request = Responses_RequestBody.parse({
    model: "gpt-5",
    input: [
      { type: "compaction", id: "cmp_1", encrypted_content: "ccipher" },
      {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "cipher",
        summary: [{ type: "summary_text", text: "pondering" }],
      },
      { role: "user", content: "hi" },
    ],
    include: ["reasoning.encrypted_content"],
    context_management: [{ type: "compaction", compact_threshold: 1000 }],
    reasoning: { effort: "low", summary: "detailed" },
    text: { verbosity: "low" },
  });
  const response = await ResponsesNonStreamingCompletion(
    request,
    provider,
    recordingSettle([]),
    "gen-native-1",
  );
  assert.equal(response.status, "completed");
  assert.ok(captured);
  const body = captured as {
    input?: Array<{ type?: string; encrypted_content?: string }>;
    context_management?: unknown;
    include?: string[];
    reasoning?: { summary?: string };
    text?: { verbosity?: string };
  };
  const compactionItem = body.input?.find((item) => item.type === "compaction");
  assert.equal(compactionItem?.encrypted_content, "ccipher");
  const reasoningItem = body.input?.find((item) => item.type === "reasoning");
  assert.equal(reasoningItem?.encrypted_content, "cipher");
  assert.deepEqual(body.context_management, [{ type: "compaction", compact_threshold: 1000 }]);
  assert.ok(body.include?.includes("reasoning.encrypted_content"));
  assert.equal(body.reasoning?.summary, "detailed");
  assert.equal(body.text?.verbosity, "low");
});

test("anthropic signature and redacted data stay distinct from encrypted reasoning", async () => {
  const response = await ResponsesNonStreamingCompletion(
    Responses_RequestBody.parse({
      model: "m",
      input: "hi",
      include: ["reasoning.encrypted_content"],
    }),
    fakeProvider([
      { type: "stream-start", warnings: [] },
      {
        type: "reasoning-start",
        id: "r1",
        providerMetadata: { anthropic: { redactedData: "blob" } },
      },
      { type: "reasoning-delta", id: "r1", delta: "thinking" },
      {
        type: "reasoning-delta",
        id: "r1",
        delta: "",
        providerMetadata: { anthropic: { signature: "sig-1" } },
      },
      {
        type: "reasoning-end",
        id: "r1",
        providerMetadata: { anthropic: { signature: "sig-1" } },
      },
      finish("stop"),
    ]),
    recordingSettle([]),
    "gen-sig-1",
  );
  const reasoning = response.output[0];
  assert.equal(reasoning?.type, "reasoning");
  if (reasoning?.type === "reasoning") {
    assert.equal(reasoning.signature, "sig-1");
    assert.equal(reasoning.redacted_data, "blob");
    assert.equal(reasoning.encrypted_content, undefined);
  }
  const replay = responsesToModelMessages(
    Responses_RequestBody.parse({
      model: "m",
      input: [
        { role: "user", content: "hi" },
        {
          type: "reasoning",
          id: "r1",
          signature: "sig-1",
          redacted_data: "blob",
          summary: [{ type: "summary_text", text: "thinking" }],
        },
      ],
    }),
  );
  const assistant = replay[1];
  assert.ok(assistant);
  assert.ok(Array.isArray(assistant.content));
  const part = assistant.content[0];
  assert.equal(part?.type, "reasoning");
  if (part?.type === "reasoning") {
    assert.equal(part.providerOptions?.anthropic?.signature, "sig-1");
    assert.equal(part.providerOptions?.anthropic?.redactedData, "blob");
    assert.equal(part.providerOptions?.openai?.reasoningEncryptedContent, undefined);
  }
});

test("multi-part OpenAI reasoning summaries merge into one item with real indexes", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    {
      type: "reasoning-start",
      id: "rs1:0",
      providerMetadata: { openai: { itemId: "rs1" } },
    },
    { type: "reasoning-delta", id: "rs1:0", delta: "A" },
    {
      type: "reasoning-end",
      id: "rs1:0",
      providerMetadata: { openai: { itemId: "rs1" } },
    },
    {
      type: "reasoning-start",
      id: "rs1:1",
      providerMetadata: { openai: { itemId: "rs1" } },
    },
    { type: "reasoning-delta", id: "rs1:1", delta: "B" },
    {
      type: "reasoning-end",
      id: "rs1:1",
      providerMetadata: { openai: { itemId: "rs1", reasoningEncryptedContent: "cipher" } },
    },
    finish("stop"),
  ]);
  const request = Responses_RequestBody.parse({
    model: "m",
    input: "hi",
    stream: true,
    include: ["reasoning.encrypted_content"],
  });
  const { stream } = await ResponsesStreamCompletion(
    request,
    provider,
    recordingSettle([]),
    "gen-multi-1",
  );
  const events = parseEvents(await new Response(stream).text());
  const doneIndexes = events
    .filter((event) => event.type === "response.reasoning_summary_text.done")
    .map((event) => event.summary_index);
  assert.deepEqual(doneIndexes, [0, 1]);
  const added = events.filter(
    (event) => event.type === "response.output_item.added" && event.item?.type === "reasoning",
  );
  assert.equal(added.length, 1);
  const last = events[events.length - 1];
  const reasoningItems = last?.response?.output.filter((item) => item.type === "reasoning");
  assert.equal(reasoningItems?.length, 1);
  assert.equal(reasoningItems?.[0]?.encrypted_content, "cipher");
});

test("native response.failed mid-stream returns a failed response with partial output", async () => {
  const response = await ResponsesNonStreamingCompletion(
    Responses_RequestBody.parse({ model: "m", input: "hi" }),
    fakeProvider([
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "kept" },
      { type: "error", error: new Error("response.failed") },
      finish("error"),
    ]),
    recordingSettle([]),
    "gen-native-fail-1",
  );
  assert.equal(response.status, "failed");
  assert.ok(response.error);
  const message = response.output[0];
  assert.equal(message?.type, "message");
  assert.equal(message?.status, "incomplete");
  if (message?.type === "message" && message.content[0]?.type === "output_text") {
    assert.equal(message.content[0].text, "kept");
  }
});

test("top_k, top-level cache_control and strict top-level validation", () => {
  assert.equal(
    Responses_RequestBody.safeParse({ model: "m", input: "hi", bogus_control: true }).success,
    false,
  );
  assert.equal(
    Responses_RequestBody.safeParse({
      model: "m",
      input: "hi",
      top_k: 40,
      cache_control: { type: "ephemeral", ttl: "1h" },
      user: "u1",
    }).success,
    true,
  );
  const request = Responses_RequestBody.parse({
    model: "m",
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "hi", cache_control: { type: "ephemeral", ttl: "5m" } },
        ],
      },
    ],
    top_k: 40,
    cache_control: { type: "ephemeral", ttl: "1h" },
    tools: [
      {
        type: "function",
        name: "lookup",
        parameters: { type: "object" },
        cache_control: { type: "ephemeral" },
      },
    ],
  });
  const messages = responsesToModelMessages(request);
  assert.ok(JSON.stringify(messages).includes('"cacheControl":{"type":"ephemeral","ttl":"5m"}'));
  const canonical = responsesToCanonical(request, fakeProvider([]));
  assert.equal(canonical.topK, 40);
  assert.equal(canonical.present.topK, true);
  assert.deepEqual(canonical.cacheControl, { type: "ephemeral", ttl: "1h" });
  const tools = canonical.buildTools();
  assert.ok(JSON.stringify(tools).includes('"cacheControl":{"type":"ephemeral"}'));
});

test("input_image detail is refused instead of dropped, and reasoning replay prefers content", () => {
  const withDetail = Responses_RequestBody.parse({
    model: "m",
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: "https://example.com/a.png", detail: "high" }],
      },
    ],
  });
  assert.throws(() => responsesToModelMessages(withDetail), /input_image detail/);
  const replay = Responses_RequestBody.parse({
    model: "m",
    input: [
      {
        type: "reasoning",
        content: [{ type: "reasoning_text", text: "full reasoning" }],
        summary: [{ type: "summary_text", text: "short summary" }],
      },
      { type: "message", role: "user", content: "hi" },
    ],
  });
  const messages = responsesToModelMessages(replay);
  const assistant = messages[0];
  assert.ok(assistant && Array.isArray(assistant.content));
  assert.equal(assistant.content[0]?.type, "reasoning");
  if (assistant.content[0]?.type === "reasoning")
    assert.equal(assistant.content[0].text, "full reasoning");
});
