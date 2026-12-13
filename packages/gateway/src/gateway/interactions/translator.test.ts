import assert from "node:assert/strict";
import { test } from "bun:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";

import type { RoutedProvider } from "../connector";
import type { PipelineCompletionContext, genCallbackType } from "../pipeline";
import {
  InteractionsNonStreamingCompletion,
  InteractionsStreamCompletion,
  createInteractionsCompletion,
  interactionsToModelMessages,
} from "./translator";
import { Interactions_RequestBody } from "./types";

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
    info: { modelId: "test", npm: "@ai-sdk/google" },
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
const settle = (calls: Settled[]) => async (gen: Settled) => {
  calls.push(gen);
};

test("Interactions request schema accepts valid bodies and rejects invalid ones", () => {
  assert.equal(
    Interactions_RequestBody.safeParse({
      model: "gemini-x",
      input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
      system_instruction: { content: [{ type: "text", text: "be brief" }] },
      tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      generation_config: { temperature: 0.5, max_output_tokens: 32 },
    }).success,
    true,
  );
  assert.equal(Interactions_RequestBody.safeParse({ model: "m" }).success, false);
  assert.equal(
    Interactions_RequestBody.safeParse({ model: "m", input: [{ type: "nope" }] }).success,
    false,
  );
});

test("steps convert to canonical messages (thought signature, function call/result)", () => {
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    system_instruction: "be brief",
    input: [
      { type: "user_input", content: [{ type: "text", text: "hi" }] },
      {
        type: "thought",
        signature: "sig-1",
        summary: [{ type: "text", text: "pondering" }],
      },
      { type: "function_call", id: "call-1", name: "lookup", arguments: { n: 1 } },
      { type: "function_result", call_id: "call-1", result: "found" },
      { type: "function_result", call_id: "call-2", result: "bad", is_error: true },
    ],
  });
  const messages = interactionsToModelMessages(request);
  assert.deepEqual(messages[0], { role: "system", content: "be brief" });
  const assistant = messages.find((message) => message.role === "assistant");
  assert.ok(assistant);
  assert.ok(Array.isArray(assistant.content));
  const [reasoning, toolCall] = assistant.content;
  assert.equal(reasoning?.type, "reasoning");
  if (reasoning?.type === "reasoning") {
    assert.deepEqual(reasoning.providerOptions, { google: { signature: "sig-1" } });
  }
  assert.equal(toolCall?.type, "tool-call");

  const results = messages.filter((message) => message.role === "tool");
  assert.equal(results.length, 2);
  const [first, second] = results;
  assert.ok(first?.role === "tool" && first.content[0]?.type === "tool-result");
  if (first?.role === "tool" && first.content[0]?.type === "tool-result") {
    assert.equal(first.content[0].toolName, "lookup");
    assert.deepEqual(first.content[0].output, { type: "text", value: "found" });
  }
  assert.ok(second?.role === "tool" && second.content[0]?.type === "tool-result");
  if (second?.role === "tool" && second.content[0]?.type === "tool-result") {
    assert.deepEqual(second.content[0].output, { type: "error-text", value: "bad" });
  }
});

test("non-streaming Interactions completion returns thought and model_output steps", async () => {
  const calls: Settled[] = [];
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
  });
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "pondering" },
    {
      type: "reasoning-end",
      id: "r1",
      providerMetadata: { google: { signature: "sig-9" } },
    },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "answer" },
    { type: "text-end", id: "t1" },
    finish("stop"),
  ]);
  const interaction = await InteractionsNonStreamingCompletion(
    request,
    provider,
    settle(calls),
    "gen-test-1",
  );
  assert.equal(interaction.id, "gen-test-1");
  assert.equal(interaction.object, "interaction");
  assert.equal(interaction.status, "completed");
  assert.deepEqual(interaction.steps, [
    {
      type: "thought",
      signature: "sig-9",
      summary: [{ type: "text", text: "pondering" }],
    },
    { type: "model_output", content: [{ type: "text", text: "answer" }] },
  ]);
  assert.equal(interaction.usage?.total_input_tokens, 4);
  assert.equal(interaction.usage?.total_output_tokens, 3);
  assert.equal(calls.length, 1);
});

test("tool calls become function_call steps with requires_action status", async () => {
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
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
    { type: "tool-input-start", id: "call-1", toolName: "lookup" },
    { type: "tool-input-delta", id: "call-1", delta: '{"n":1}' },
    { type: "tool-input-end", id: "call-1" },
    { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: '{"n":1}' },
    finish("tool-calls"),
  ]);
  const interaction = await InteractionsNonStreamingCompletion(
    request,
    provider,
    settle([]),
    "gen-test-2",
  );
  assert.equal(interaction.status, "requires_action");
  assert.deepEqual(interaction.steps, [
    { type: "function_call", id: "call-1", name: "lookup", arguments: { n: 1 } },
  ]);
});

test("streaming Interactions completion emits step events ending in interaction.completed and done", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "hello" },
    { type: "text-end", id: "t1" },
    finish("stop"),
  ]);
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
    stream: true,
  });
  const { stream, finalPayload } = await InteractionsStreamCompletion(
    request,
    provider,
    settle([]),
    "gen-stream-1",
  );
  const text = await new Response(stream).text();
  const names = text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const [eventLine, dataLine] = frame.split("\n");
      assert.ok(eventLine);
      assert.ok(dataLine);
      if (dataLine === "data: [DONE]") return eventLine.slice("event: ".length);
      const body = JSON.parse(dataLine.slice("data: ".length)) as { event_type?: string };
      return body.event_type ?? eventLine.slice("event: ".length);
    });
  assert.deepEqual(names, [
    "interaction.created",
    "step.start",
    "step.delta",
    "step.stop",
    "interaction.completed",
    "done",
  ]);
  const final = finalPayload?.() as { steps: Array<{ type: string }> } | undefined;
  assert.deepEqual(
    final?.steps.map((step) => step.type),
    ["model_output"],
  );
});

test("previous_interaction_id and background are refused explicitly before routing", async () => {
  const context = {} as PipelineCompletionContext;
  for (const refusedInput of [{ previous_interaction_id: "v1_abc" }, { background: true }]) {
    const request = Interactions_RequestBody.parse({
      model: "gemini-x",
      input: "hi",
      ...refusedInput,
    });
    const response = await createInteractionsCompletion(request, context);
    assert.equal(response.status, 400);
    const field = Object.keys(refusedInput)[0];
    const body = (await response.json()) as {
      error: { message: string; code: number; status: string };
    };
    assert.ok(body.error.message.includes(field ?? ""), body.error.message);
    assert.equal(body.error.code, 400);
    assert.equal(body.error.status, "INVALID_ARGUMENT");
  }
});
