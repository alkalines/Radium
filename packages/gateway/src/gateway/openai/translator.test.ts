import assert from "node:assert/strict";
import { test } from "bun:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";

import type { RoutedProvider } from "../connector";
import {
  CompletionRequestError,
  CompletionStreamError,
  NonStreamingCompletion,
  openAIToModelMessages,
  StreamCompletion,
} from "./translator";
import { ChatCompletions_RequestBody } from "./types";

test("settles streaming billing once when aborted after provider dispatch", async () => {
  let resolveDispatch!: () => void;
  const providerDispatched = new Promise<void>((resolve) => {
    resolveDispatch = resolve;
  });
  const requestController = new AbortController();
  let billingMutationCalls = 0;
  let resolveBilling!: () => void;
  const billingMutation = new Promise<void>((resolve) => {
    resolveBilling = resolve;
  });

  const model = {
    specificationVersion: "v4" as const,
    provider: "test",
    modelId: "test-model",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("unused");
    },
    doStream: async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
      const stream = new ReadableStream({
        start(controller) {
          const abort = () => controller.error(abortSignal?.reason);
          abortSignal?.addEventListener("abort", abort, { once: true });
        },
      });
      resolveDispatch();
      return { stream };
    },
  };
  const provider = {
    connector: () => model,
    info: { modelId: "test-model" },
  } as unknown as RoutedProvider;

  const output = await StreamCompletion(
    {
      messages: [{ role: "user", content: "hello" }],
      model: "test-model",
      stream: true,
    },
    provider,
    async () => {
      billingMutationCalls += 1;
      resolveBilling();
    },
    requestController.signal,
  );

  const reader = output.getReader();
  await providerDispatched;
  requestController.abort();
  await reader.cancel();
  await billingMutation;

  assert.equal(billingMutationCalls, 1);
});

test("preserves custom tool input even when it resembles JSON", () => {
  const request = ChatCompletions_RequestBody.parse({
    model: "test",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { type: "custom", id: "call-1", custom: { name: "code", input: '{"value":1}' } },
        ],
      },
    ],
  });
  const message = openAIToModelMessages(request.messages)[0];
  assert.ok(message);
  assert.equal(message.role, "assistant");
  assert.ok(Array.isArray(message.content));
  assert.ok(message.content[0]);
  assert.equal(message.content[0].type, "tool-call");
  if (message.content[0].type === "tool-call")
    assert.equal(message.content[0].input, '{"value":1}');
});

test('reasoning_effort "none" is accepted and flows to the connector and provider options', async () => {
  const parsed = ChatCompletions_RequestBody.safeParse({
    model: "test",
    messages: [{ role: "user", content: "hello" }],
    reasoning_effort: "none",
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.equal(parsed.data.reasoning_effort, "none");

  const connectorSettings: Array<{ reasoning?: { effort?: string } } | undefined> = [];
  const providerOptionsSeen: Array<Record<string, unknown> | undefined> = [];
  const provider = {
    info: { modelId: "test", npm: "@ai-sdk/openai" },
    connector: (_modelId: string, settings?: { reasoning?: { effort?: string } }) => {
      connectorSettings.push(settings);
      return {
        specificationVersion: "v4" as const,
        provider: "test",
        modelId: "test",
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error("unused");
        },
        doStream: async (options: { providerOptions?: Record<string, unknown> }) => {
          providerOptionsSeen.push(options.providerOptions);
          return {
            stream: new ReadableStream<LanguageModelV4StreamPart>({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: {
                      total: 1,
                      noCache: 1,
                      cacheRead: undefined,
                      cacheWrite: undefined,
                    },
                    outputTokens: { total: 1, text: 1, reasoning: undefined },
                  },
                });
                controller.close();
              },
            }),
          };
        },
      };
    },
  } as unknown as RoutedProvider;
  await NonStreamingCompletion(parsed.data, provider, async () => undefined);
  assert.equal(connectorSettings[0]?.reasoning?.effort, "none");
  const openai = providerOptionsSeen[0]?.openai as { reasoningEffort?: string } | undefined;
  assert.equal(openai?.reasoningEffort, "none");
});

test("rejects unsupported price constraints instead of silently routing without them", () => {
  assert.equal(
    ChatCompletions_RequestBody.safeParse({
      model: "test",
      messages: [],
      provider: { max_price: { prompt: 1 } },
    }).success,
    false,
  );
});

test("non-streaming completion retains every parallel function call", async () => {
  const parts: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { type: "tool-input-start", id: "a", toolName: "lookup" },
    { type: "tool-input-start", id: "b", toolName: "lookup" },
    { type: "tool-input-end", id: "a" },
    { type: "tool-input-end", id: "b" },
    { type: "tool-call", toolCallId: "a", toolName: "lookup", input: '{"n":1}' },
    { type: "tool-call", toolCallId: "b", toolName: "lookup", input: '{"n":2}' },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 2, text: 2, reasoning: undefined },
      },
    },
  ];
  const provider = {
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
  const response = await NonStreamingCompletion(
    {
      model: "test",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            parameters: { type: "object", properties: { n: { type: "number" } } },
          },
        },
      ],
    },
    provider,
    async () => undefined,
  );
  assert.ok(response.choices[0]);
  assert.deepEqual(
    response.choices[0].message.tool_calls?.map(
      (call) => "function" in call && call.function.arguments,
    ),
    ['{"n":1}', '{"n":2}'],
  );
  assert.equal(response.choices[0].finish_reason, "tool_calls");
});

test("inference mode overrides reach upstream and explicit service tiers win", async () => {
  const calls: Array<
    | {
        openai?: { serviceTier?: string; reasoningMode?: string };
        anthropic?: { speed?: string };
      }
    | undefined
  > = [];
  const headers: Array<Record<string, string> | undefined> = [];
  const provider = {
    info: {
      modelId: "test",
      npm: "@ai-sdk/openai",
      inferenceMode: { id: "fast", provider_body: { service_tier: "priority" } },
    },
    connector: () => ({
      specificationVersion: "v4" as const,
      provider: "test",
      modelId: "test",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("unused");
      },
      doStream: async (options: {
        providerOptions?: Record<string, unknown>;
        headers?: Record<string, string>;
      }) => {
        calls.push(options.providerOptions as (typeof calls)[number]);
        headers.push(options.headers);
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: undefined },
                },
              });
              controller.close();
            },
          }),
        };
      },
    }),
  } as unknown as RoutedProvider;
  const request = { model: "test", messages: [{ role: "user" as const, content: "hello" }] };
  await NonStreamingCompletion(request, provider, async () => undefined);
  assert.equal(calls[0]?.openai?.serviceTier, "priority");
  await NonStreamingCompletion(
    { ...request, service_tier: "default" },
    provider,
    async () => undefined,
  );
  assert.equal(calls[1]?.openai?.serviceTier, "default");
  provider.info.inferenceMode = { id: "pro", provider_body: { reasoning: { mode: "pro" } } };
  await NonStreamingCompletion(request, provider, async () => undefined);
  assert.equal(calls[2]?.openai?.reasoningMode, "pro");
  assert.equal(calls[2]?.openai?.serviceTier, undefined);
  provider.info.npm = "@ai-sdk/anthropic";
  provider.info.inferenceMode = {
    id: "fast",
    provider_body: { speed: "fast" },
    provider_headers: { "anthropic-beta": "fast-mode-2026-02-01" },
  };
  await NonStreamingCompletion(request, provider, async () => undefined);
  assert.equal(calls[3]?.anthropic?.speed, "fast");
  assert.equal(headers[3]?.["anthropic-beta"], "fast-mode-2026-02-01");
  await NonStreamingCompletion(
    { ...request, service_tier: "default" },
    provider,
    async () => undefined,
  );
  assert.equal(calls[4]?.anthropic?.speed, "standard");
  assert.equal(headers[4]?.["anthropic-beta"], undefined);
});

/** A test provider whose connector is never dispatched unless `stream` is supplied. */
function fakeRoutedProvider(npm: string, stream?: () => ReadableStream<LanguageModelV4StreamPart>) {
  return {
    info: { modelId: "test", npm },
    connector: () => ({
      specificationVersion: "v4" as const,
      provider: "test",
      modelId: "test",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("unused");
      },
      doStream: async () => ({
        stream: stream
          ? stream()
          : new ReadableStream<LanguageModelV4StreamPart>({
              start(controller) {
                controller.close();
              },
            }),
      }),
    }),
  } as unknown as RoutedProvider;
}

test("per-connector capability gaps are flagged so routing can fail over", async () => {
  const isCapability = (error: unknown) =>
    error instanceof CompletionRequestError && error.capability;

  // Custom tools need a Responses provider; an Anthropic connector lacks them.
  await assert.rejects(
    NonStreamingCompletion(
      {
        model: "test",
        messages: [{ role: "user", content: "hello" }],
        tools: [{ type: "custom", custom: { name: "code" } }],
      },
      fakeRoutedProvider("@ai-sdk/anthropic"),
      async () => undefined,
    ),
    isCapability,
  );

  // Explicit cache directives need OpenRouter or Anthropic; a compatible connector lacks them.
  await assert.rejects(
    NonStreamingCompletion(
      {
        model: "test",
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }],
          },
        ],
      },
      fakeRoutedProvider("@ai-sdk/openai-compatible"),
      async () => undefined,
    ),
    isCapability,
  );
});

test("request errors invalid for every provider are not flagged as capability", async () => {
  const isUniversal = (error: unknown) =>
    error instanceof CompletionRequestError && !error.capability;

  await assert.rejects(
    NonStreamingCompletion(
      { model: "test", n: 2, messages: [{ role: "user", content: "hello" }] },
      fakeRoutedProvider("@ai-sdk/openai-compatible"),
      async () => undefined,
    ),
    isUniversal,
  );

  // Invalid JSON function arguments fail identically on every provider.
  const request = ChatCompletions_RequestBody.parse({
    model: "test",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { type: "function", id: "call-1", function: { name: "lookup", arguments: "{" } },
        ],
      },
    ],
  });
  assert.throws(
    () => openAIToModelMessages(request.messages),
    (error: unknown) => error instanceof CompletionRequestError && !error.capability,
  );
});

test("an unsupported-setting warning at stream start surfaces as a capability stream error", async () => {
  const provider = fakeRoutedProvider("@ai-sdk/openai-compatible", () => {
    const parts: LanguageModelV4StreamPart[] = [
      {
        type: "stream-start",
        warnings: [{ type: "unsupported", feature: "temperature", details: "No temperature." }],
      },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
      },
    ];
    return new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
  });

  await assert.rejects(
    NonStreamingCompletion(
      { model: "test", temperature: 1, messages: [{ role: "user", content: "hello" }] },
      provider,
      async () => undefined,
    ),
    // The SDK surfaces the transform throw directly or wrapped as a stream error.
    (error: unknown) =>
      (error instanceof CompletionRequestError && error.capability) ||
      (error instanceof CompletionStreamError &&
        error.upstreamError instanceof CompletionRequestError &&
        error.upstreamError.capability &&
        !error.outputStarted),
  );
});
