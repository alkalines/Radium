import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";

import type { RoutedProvider } from "../connector";
import type { PipelineCompletionContext, genCallbackType } from "../pipeline";
import {
  InteractionsNonStreamingCompletion,
  InteractionsStreamCompletion,
  createInteractionsCompletion,
  interactionsToModelMessages,
  interactionsToCanonical,
} from "./translator";
import { Interactions_RequestBody, type Interactions_Response_Type } from "./types";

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
    assert.deepEqual(reasoning.providerOptions, {
      google: { signature: "sig-1" },
      openrouter: {
        reasoning_details: [
          {
            format: "google-gemini-v1",
            type: "reasoning.text",
            text: "pondering",
            signature: "sig-1",
          },
        ],
      },
    });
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

test("stateful Interactions fields are refused through the shared pipeline", async () => {
  const context = {
    workspaceId: "ws-test",
    headers: new Headers(),
    deps: { config: { authSecret: "test-secret" } },
  } as unknown as PipelineCompletionContext;
  for (const refusedInput of [
    { previous_interaction_id: "v1_abc" },
    { background: true },
    { store: true },
  ]) {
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

test("canonical mapping honors thinking, tool choice, format, modalities and tier", () => {
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
    service_tier: "standard",
    response_modalities: ["text", "image"],
    response_format: [
      {
        type: "text",
        mime_type: "application/json",
        schema: { type: "object", properties: { caption: { type: "string" } } },
      },
      { type: "image", mime_type: "image/png", aspect_ratio: "1:1" },
    ],
    generation_config: { thinking_level: "high", thinking_summaries: "auto", tool_choice: "any" },
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
    min_p: 0.1,
    top_a: 0.9,
    repetition_penalty: 1.1,
  });
  const canonical = interactionsToCanonical(request);
  assert.equal(canonical.reasoningEffort, "high");
  assert.deepEqual(canonical.reasoning, { effort: "high" });
  assert.equal(canonical.toolChoice, "required");
  assert.equal(canonical.serviceTier, "default");
  assert.equal(canonical.minP, 0.1);
  assert.equal(canonical.topA, 0.9);
  assert.equal(canonical.repetitionPenalty, 1.1);
  assert.equal(canonical.responseFormat, undefined);
  assert.deepEqual(canonical.googleOptions, {
    thinkingSummaries: "auto",
    responseModalities: ["text", "image"],
    responseFormat: [
      {
        type: "text",
        mimeType: "application/json",
        schema: { type: "object", properties: { caption: { type: "string" } } },
      },
      { type: "image", mimeType: "image/png", aspectRatio: "1:1" },
    ],
  });
  const single = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
    generation_config: {
      tool_choice: { allowed_tools: { mode: "validated", tools: ["lookup"] } },
    },
  });
  assert.deepEqual(interactionsToCanonical(single).toolChoice, {
    type: "tool",
    toolName: "lookup",
  });
  const multi = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
    generation_config: {
      tool_choice: { allowed_tools: { mode: "validated", tools: ["a", "b"] } },
    },
  });
  assert.throws(() => interactionsToCanonical(multi), /more than one tool/);
});

test("URL audio/video/documents become file parts and inline documents are refused", () => {
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: [
      {
        type: "user_input",
        content: [
          { type: "text", text: "describe" },
          { type: "audio", uri: "https://example.com/clip.mp3" },
          { type: "video", uri: "https://example.com/movie.mp4" },
          { type: "document", uri: "https://example.com/report.pdf" },
          { type: "image", data: "aGVsbG8=", mime_type: "image/png" },
        ],
      },
    ],
  });
  const messages = interactionsToModelMessages(request);
  const user = messages.find((message) => message.role === "user");
  assert.ok(user && Array.isArray(user.content));
  const summary = user.content.map((part) => {
    if (part.type === "file") {
      const data = part.data as unknown;
      return ["file", part.mediaType, data instanceof URL ? data.href : String(data)];
    }
    if (part.type === "image") return ["image", part.mediaType, String(part.image)];
    return ["text", part.type === "text" ? part.text : ""];
  });
  assert.deepEqual(summary, [
    ["text", "describe"],
    ["file", "audio/mpeg", "https://example.com/clip.mp3"],
    ["file", "video/mp4", "https://example.com/movie.mp4"],
    ["file", "application/pdf", "https://example.com/report.pdf"],
    ["image", "image/png", "aGVsbG8="],
  ]);
  const inline = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: [
      {
        type: "user_input",
        content: [{ type: "document", data: "aGVsbG8=", mime_type: "application/pdf" }],
      },
    ],
  });
  assert.throws(() => interactionsToModelMessages(inline), /inline data is not supported/);
});

test("multimodal function results keep ordered SDK content parts", () => {
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: [
      { type: "function_call", id: "c1", name: "lookup" },
      {
        type: "function_result",
        call_id: "c1",
        result: [
          { type: "text", text: "look" },
          { type: "image", uri: "https://example.com/shot.png" },
          { type: "audio", uri: "https://example.com/clip.wav" },
        ],
      },
    ],
  });
  const messages = interactionsToModelMessages(request);
  const tool = messages.find((message) => message.role === "tool");
  assert.ok(tool && tool.content[0]?.type === "tool-result");
  const output = tool.content[0].output;
  assert.equal(output.type, "content");
  if (output.type === "content") {
    const kinds = output.value.map((part) => {
      if (part.type === "text") return "text:" + part.text;
      if (part.type === "file") return "file:" + part.mediaType;
      return part.type;
    });
    assert.deepEqual(kinds, ["text:look", "file:image/png", "file:audio/wav"]);
    const hrefs = output.value.map((part) =>
      part.type === "file" && part.data.type === "url" ? part.data.url.href : "",
    );
    assert.deepEqual(hrefs, ["", "https://example.com/shot.png", "https://example.com/clip.wav"]);
  }
});

test("streaming file parts become ordered non-text output with token breakdown", async () => {
  const filePart = (mediaType: string, data: string) =>
    ({
      type: "file",
      mediaType,
      data: { type: "data", data },
    }) as unknown as LanguageModelV4StreamPart;
  const parts: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "hi" },
    filePart("image/png", "aGVsbG8="),
    filePart("audio/mpeg", "d29ybGQ="),
    { type: "text-end", id: "t1" },
    {
      type: "finish",
      finishReason: { unified: "stop" as never, raw: "STOP" },
      usage: {
        inputTokens: { total: 4, noCache: 4, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 3, text: 3, reasoning: undefined },
        raw: {
          total_tool_use_tokens: 2,
          input_tokens_by_modality: [{ modality: "audio", tokens: 4 }],
          output_tokens_by_modality: [{ modality: "image", tokens: 7 }],
        },
      },
    } as unknown as LanguageModelV4StreamPart,
  ];
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
    stream: true,
    service_tier: "flex",
    response_modalities: ["text", "image", "audio"],
  });
  const { stream, finalPayload } = await InteractionsStreamCompletion(
    request,
    fakeProvider(parts),
    settle([]),
    "gen-file-1",
  );
  const text = await new Response(stream).text();
  assert.ok(text.includes('"type":"image"'), text);
  assert.ok(text.includes('"type":"audio"'), text);
  const final = finalPayload?.() as Interactions_Response_Type | undefined;
  assert.ok(final);
  assert.equal(final.service_tier, "flex");
  assert.deepEqual(final.response_modalities, ["text", "image", "audio"]);
  assert.deepEqual(final.usage?.total_tool_use_tokens, 2);
  assert.deepEqual(final.usage?.input_tokens_by_modality, [{ modality: "audio", tokens: 4 }]);
  assert.deepEqual(final.usage?.output_tokens_by_modality, [{ modality: "image", tokens: 7 }]);
  const outputSteps = final.steps.filter((step) => step.type === "model_output");
  assert.equal(outputSteps.length, 1);
  const first = outputSteps[0];
  assert.ok(first?.type === "model_output");
  if (first?.type === "model_output") {
    assert.deepEqual(
      first.content.map((block) => block.type),
      ["text", "image", "audio"],
    );
  }
});

test("native wire through the real Google interactions SDK with stub fetch", async () => {
  const frame = (event: string, data: unknown) =>
    "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
  const usage = {
    total_input_tokens: 10,
    total_output_tokens: 5,
    total_thought_tokens: 2,
    total_cached_tokens: 1,
    total_tool_use_tokens: 3,
    input_tokens_by_modality: [{ modality: "audio", tokens: 4 }],
    output_tokens_by_modality: [
      { modality: "image", tokens: 9 },
      { modality: "text", tokens: 5 },
    ],
  };
  const sse =
    frame("interaction.created", {
      event_type: "interaction.created",
      interaction: {
        id: "v1_native",
        status: "in_progress",
        object: "interaction",
        model: "gemini-3.5-flash",
      },
    }) +
    frame("step.start", {
      event_type: "step.start",
      index: 0,
      step: {
        type: "thought",
        signature: "sig-native",
        summary: [{ type: "text", text: "pondering" }],
      },
    }) +
    frame("step.stop", { event_type: "step.stop", index: 0 }) +
    frame("step.start", { event_type: "step.start", index: 1, step: { type: "model_output" } }) +
    frame("step.delta", {
      event_type: "step.delta",
      index: 1,
      delta: { type: "image", data: "aGVsbG8=", mime_type: "image/png" },
    }) +
    frame("step.delta", {
      event_type: "step.delta",
      index: 1,
      delta: { type: "text", text: "caption" },
    }) +
    frame("step.delta", {
      event_type: "step.delta",
      index: 1,
      delta: { type: "video", uri: "https://example.invalid/video.mp4", mime_type: "video/mp4" },
    }) +
    frame("step.delta", {
      event_type: "step.delta",
      index: 1,
      delta: { type: "audio", data: "aGVsbG8=", mime_type: "audio/wav" },
    }) +
    frame("step.stop", { event_type: "step.stop", index: 1 }) +
    frame("step.start", {
      event_type: "step.start",
      index: 2,
      step: { type: "function_call", id: "call-1", name: "lookup", arguments: {} },
    }) +
    frame("step.delta", {
      event_type: "step.delta",
      index: 2,
      delta: { type: "arguments_delta", arguments: '{"q":"x"}' },
    }) +
    frame("step.stop", { event_type: "step.stop", index: 2 }) +
    frame("interaction.completed", {
      event_type: "interaction.completed",
      interaction: {
        id: "v1_native",
        status: "completed",
        object: "interaction",
        model: "gemini-3.5-flash",
        usage,
        service_tier: "priority",
      },
    }) +
    "event: done\ndata: [DONE]\n\n";
  let capturedBody: { [key: string]: unknown } = {};
  const google = createGoogleGenerativeAI({
    apiKey: "test-key",
    baseURL: "https://example.invalid/v1beta",
    fetch: Object.assign(
      async (_url: unknown, init?: { body?: unknown }) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as { [key: string]: unknown };
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      },
      { preconnect: fetch.preconnect },
    ),
  });
  const provider = {
    info: { modelId: "gemini-3.5-flash", npm: "@ai-sdk/google" },
    connector: () => google.interactions("gemini-3.5-flash"),
  } as unknown as RoutedProvider;
  const request = Interactions_RequestBody.parse({
    model: "gemini-3.5-flash",
    input: [
      {
        type: "user_input",
        content: [
          { type: "text", text: "describe" },
          { type: "audio", uri: "https://example.com/clip.mp3" },
        ],
      },
    ],
    tools: [
      {
        type: "function",
        name: "lookup",
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    ],
    generation_config: { thinking_level: "high", thinking_summaries: "auto", tool_choice: "any" },
    response_format: [
      {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: { caption: { type: "string" } },
          required: ["caption"],
        },
      },
      { type: "image", mime_type: "image/png" },
    ],
    response_modalities: ["text", "image", "video", "audio"],
    service_tier: "priority",
  });
  const interaction = await InteractionsNonStreamingCompletion(
    request,
    provider,
    settle([]),
    "gen-native-1",
  );
  assert.equal(capturedBody.store, false);
  assert.equal(capturedBody.service_tier, "priority");
  assert.deepEqual(capturedBody.response_modalities, ["text", "image", "video", "audio"]);
  const generation = capturedBody.generation_config as { [key: string]: unknown };
  assert.equal(generation.thinking_level, "high");
  assert.equal(generation.thinking_summaries, "auto");
  assert.equal(generation.tool_choice, "any");
  const entries = capturedBody.response_format as { [key: string]: unknown }[];
  assert.ok(
    entries.some((entry) => entry.type === "image"),
    JSON.stringify(entries),
  );
  assert.ok(
    entries.some((entry) => entry.type === "text" && entry.mime_type === "application/json"),
    JSON.stringify(entries),
  );
  const inputSteps = capturedBody.input as { [key: string]: unknown }[];
  const serializedInput = JSON.stringify(inputSteps);
  assert.ok(serializedInput.includes("https://example.com/clip.mp3"), serializedInput);
  assert.equal(interaction.service_tier, "priority");
  assert.deepEqual(interaction.response_modalities, ["text", "image", "video", "audio"]);
  assert.deepEqual(interaction.usage?.total_tool_use_tokens, 3);
  assert.deepEqual(interaction.usage?.output_tokens_by_modality, [
    { modality: "image", tokens: 9 },
    { modality: "text", tokens: 5 },
  ]);
  const flat: string[] = [];
  for (const step of interaction.steps) {
    if (step.type === "thought") {
      assert.equal(step.signature, "sig-native");
      flat.push("thought");
    } else if (step.type === "model_output") {
      for (const block of step.content) {
        if (block.type === "video") assert.equal(block.uri, "https://example.invalid/video.mp4");
        flat.push(block.type);
      }
    } else {
      flat.push(step.type);
    }
  }
  assert.deepEqual(flat, ["thought", "image", "text", "video", "audio", "function_call"]);
});

test("usage does not double-count thought tokens", async () => {
  const request = Interactions_RequestBody.parse({ model: "gemini-x", input: "hi" });
  const rawFinish = {
    type: "finish",
    finishReason: { unified: "stop" as never, raw: "STOP" },
    usage: {
      inputTokens: { total: 10, noCache: 9, cacheRead: 1, cacheWrite: undefined },
      outputTokens: { total: 7, text: 5, reasoning: 2 },
      raw: {
        total_input_tokens: 10,
        total_output_tokens: 5,
        total_thought_tokens: 2,
        total_cached_tokens: 1,
        total_tokens: 17,
      },
    },
  } as unknown as LanguageModelV4StreamPart;
  const withRaw = await InteractionsNonStreamingCompletion(
    request,
    fakeProvider([{ type: "stream-start", warnings: [] }, rawFinish]),
    settle([]),
    "gen-usage-raw",
  );
  assert.equal(withRaw.usage?.total_output_tokens, 5);
  assert.equal(withRaw.usage?.total_thought_tokens, 2);
  assert.equal(withRaw.usage?.total_cached_tokens, 1);
  assert.equal(withRaw.usage?.total_tokens, 17);
  const derivedFinish = {
    type: "finish",
    finishReason: { unified: "stop" as never, raw: "STOP" },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 7, text: 5, reasoning: 2 },
    },
  } as unknown as LanguageModelV4StreamPart;
  const derived = await InteractionsNonStreamingCompletion(
    request,
    fakeProvider([{ type: "stream-start", warnings: [] }, derivedFinish]),
    settle([]),
    "gen-usage-derived",
  );
  assert.equal(derived.usage?.total_output_tokens, 5);
  assert.equal(derived.usage?.total_thought_tokens, 2);
});

test("streamed function call emits signature delta after argument deltas", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "tool-input-start", id: "call-1", toolName: "lookup" },
    { type: "tool-input-delta", id: "call-1", delta: '{"q":1}' },
    {
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "lookup",
      input: '{"q":1}',
      providerMetadata: { google: { signature: "sig-call" } },
    } as unknown as LanguageModelV4StreamPart,
    finish("tool-calls"),
  ]);
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
    stream: true,
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
  });
  const { stream, finalPayload } = await InteractionsStreamCompletion(
    request,
    provider,
    settle([]),
    "gen-sig-1",
  );
  const text = await new Response(stream).text();
  assert.ok(text.includes('"arguments":""'), text);
  assert.ok(text.includes('"signature":"sig-call"'), text);
  const final = finalPayload?.() as Interactions_Response_Type | undefined;
  const call = final?.steps.find((step) => step.type === "function_call");
  assert.ok(call?.type === "function_call");
  assert.equal(call.signature, "sig-call");
});

test("truncated generation reports incomplete and default tier maps back to standard", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    { type: "raw", rawValue: { service_tier: "default" } } as unknown as LanguageModelV4StreamPart,
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "partial" },
    { type: "text-end", id: "t1" },
    finish("length"),
  ]);
  const request = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: "hi",
    service_tier: "standard",
  });
  const interaction = await InteractionsNonStreamingCompletion(
    request,
    provider,
    settle([]),
    "gen-trunc-1",
  );
  assert.equal(interaction.status, "incomplete");
  assert.equal(interaction.service_tier, "standard");
});

test("custom google.media_url parts preserve URI-backed output", async () => {
  const provider = fakeProvider([
    { type: "stream-start", warnings: [] },
    {
      type: "custom",
      kind: "google.media_url",
      providerMetadata: { google: { uri: "gcs://bucket/movie.mp4", mediaType: "video/mp4" } },
    } as unknown as LanguageModelV4StreamPart,
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "caption" },
    { type: "text-end", id: "t1" },
    finish("stop"),
  ]);
  const request = Interactions_RequestBody.parse({ model: "gemini-x", input: "hi", stream: true });
  const { stream, finalPayload } = await InteractionsStreamCompletion(
    request,
    provider,
    settle([]),
    "gen-url-1",
  );
  const text = await new Response(stream).text();
  assert.ok(text.includes('"uri":"gcs://bucket/movie.mp4"'), text);
  const final = finalPayload?.() as Interactions_Response_Type | undefined;
  const blocks = (final?.steps ?? []).flatMap((step) =>
    step.type === "model_output" ? step.content : [],
  );
  assert.ok(
    blocks.some((block) => block.type === "video" && block.uri === "gcs://bucket/movie.mp4"),
  );
});

test("request schema strictly rejects unknown fields and invalid controls", () => {
  const base = { model: "gemini-x", input: "hi" };
  assert.equal(Interactions_RequestBody.safeParse({ ...base, mystery: 1 }).success, false);
  assert.equal(
    Interactions_RequestBody.safeParse({ ...base, generation_config: { mystery: 1 } }).success,
    false,
  );
  assert.equal(
    Interactions_RequestBody.safeParse({
      ...base,
      generation_config: { thinking_level: "extreme" },
    }).success,
    false,
  );
  assert.equal(
    Interactions_RequestBody.safeParse({ ...base, service_tier: "turbo" }).success,
    false,
  );
});

test("function result validation rejects bad blocks, mixed media errors and image mime bypasses", () => {
  const withResult = (result: unknown, extra: { [key: string]: unknown } = {}) =>
    Interactions_RequestBody.parse({
      model: "gemini-x",
      input: [
        { type: "function_call", id: "c1", name: "lookup" },
        { type: "function_result", call_id: "c1", result, ...extra },
      ],
    });
  assert.throws(
    () => interactionsToModelMessages(withResult([{ type: "nope" }])),
    /Unsupported function_result/,
  );
  assert.throws(() => interactionsToModelMessages(withResult([42])), /must be objects/);
  assert.throws(
    () =>
      interactionsToModelMessages(
        withResult(
          [
            { type: "text", text: "bad" },
            { type: "image", uri: "https://example.com/x.png" },
          ],
          { is_error: true },
        ),
      ),
    /cannot carry media/,
  );
  const bypass = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: [
      {
        type: "user_input",
        content: [{ type: "image", data: "aGVsbG8=", mime_type: "application/pdf" }],
      },
    ],
  });
  assert.throws(() => interactionsToModelMessages(bypass), /image media type/);
  const dataUrl = Interactions_RequestBody.parse({
    model: "gemini-x",
    input: [
      {
        type: "user_input",
        content: [
          { type: "image", data: "data:image/png;base64,aGVsbG8=", mime_type: "image/png" },
        ],
      },
    ],
  });
  assert.throws(() => interactionsToModelMessages(dataUrl), /data URL/);
});

test("media in system_instruction is refused instead of dropped", () => {
  const request = Interactions_RequestBody.parse({
    model: "m",
    system_instruction: [{ type: "image", uri: "https://example.com/a.png" }],
    input: "hi",
  });
  assert.throws(() => interactionsToModelMessages(request), /system_instruction/);
});
