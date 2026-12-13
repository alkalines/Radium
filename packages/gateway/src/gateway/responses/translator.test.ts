import assert from "node:assert/strict";
import { test } from "bun:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";

import type { RoutedProvider } from "../connector";
import type { PipelineCompletionContext, genCallbackType } from "../pipeline";
import {
  ResponsesNonStreamingCompletion,
  ResponsesStreamCompletion,
  createResponsesCompletion,
  responsesToModelMessages,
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
    assert.deepEqual(reasoning.providerOptions, {
      openai: { itemId: "rs_1", reasoningEncryptedContent: "cipher" },
    });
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
    assert.equal(message.content[0]?.text, "answer");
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
