import { expect, test } from "bun:test";
import { createOpenRouter, type OpenRouterChatSettings } from "@openrouter/ai-sdk-provider";
import type { RoutedProvider } from "./connector";
import { createAISDKStream, type RawFacts } from "./pipeline";
import { routerReasoning } from "./reasoning";

// An encrypted continuation can arrive without any visible reasoning text. Exercise the
// actual provider parser: it does not send a reasoning-start event in that case.
for (const exclude of [false, true]) {
  test(`OpenRouter preserves encrypted-only turns and sampling (exclude=${exclude})`, async () => {
    const bodies: unknown[] = [];
    const router = createOpenRouter({
      apiKey: "fixture",
      fetch: Object.assign(
        async (_url: unknown, init?: { body?: unknown }) => {
          bodies.push(JSON.parse(String(init?.body)));
          const frames = [
            {
              reasoning_details: [
                {
                  type: "reasoning.encrypted",
                  format: "openai-responses-v1",
                  id: "rs_original",
                  data: "opaque",
                },
              ],
            },
            { content: "answer" },
            {},
          ].map(
            (delta, index) =>
              `data: ${JSON.stringify({
                id: "upstream-gen",
                model: "test",
                object: "chat.completion.chunk",
                created: 1,
                choices: [{ index: 0, delta, finish_reason: index === 2 ? "stop" : null }],
              })}\n\n`,
          );
          return new Response(frames.join("") + "data: [DONE]\n\n", {
            headers: { "content-type": "text/event-stream" },
          });
        },
        { preconnect: fetch.preconnect },
      ),
    });
    const provider: RoutedProvider = {
      info: { modelId: "test", npm: "@openrouter/ai-sdk-provider" } as RoutedProvider["info"],
      connector: (model, settings) => router.chat(model, settings as OpenRouterChatSettings),
      embeddingModel: (modelId) => router.textEmbeddingModel(modelId),
      decisionModel: () => {
        throw new Error("decision model unused");
      },
      extractionModel: () => {
        throw new Error("extraction model unused");
      },
    };
    const rawFacts: RawFacts = {};
    const result = createAISDKStream(
      {
        messages: [
          { role: "user", content: "first" },
          {
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "signed",
                providerOptions: {
                  openrouter: {
                    reasoning_details: [
                      {
                        type: "reasoning.text",
                        text: "signed",
                        signature: "sig",
                        format: "google-gemini-v1",
                      },
                    ],
                  },
                },
              },
              {
                type: "reasoning",
                text: "",
                providerOptions: {
                  openrouter: {
                    reasoning_details: [
                      {
                        type: "reasoning.encrypted",
                        data: "prior",
                        format: "openai-responses-v1",
                        id: "rs_prior",
                      },
                    ],
                  },
                },
              },
              { type: "text", text: "first answer" },
            ],
          },
          { role: "user", content: "hi" },
        ],
        buildTools: () => ({}),
        reasoning: { exclude },
        topK: 4,
        minP: 0.2,
        topA: 0.3,
        repetitionPenalty: 1.2,
        present: {
          stop: false,
          topK: false,
          seed: false,
          presencePenalty: false,
          frequencyPenalty: false,
        },
      },
      provider,
      new AbortController().signal,
      { rawFacts },
    );
    const continuations = [];
    let text = "";
    for await (const part of result.stream) {
      if (part.type === "error") throw part.error;
      if (part.type === "reasoning-end") continuations.push(routerReasoning(part.providerMetadata));
      if (part.type === "text-delta") text += part.text;
    }
    expect(text).toBe("answer");
    expect(continuations).toEqual(
      exclude ? [] : [{ id: "rs_original", encrypted: "opaque", format: "openai-responses-v1" }],
    );
    expect(bodies[0]).toMatchObject({
      messages: [
        { role: "user" },
        {
          role: "assistant",
          reasoning_details: [
            { type: "reasoning.text", signature: "sig", format: "google-gemini-v1" },
            { type: "reasoning.encrypted", id: "rs_prior", data: "prior" },
          ],
        },
        { role: "user" },
      ],
      top_k: 4,
      min_p: 0.2,
      top_a: 0.3,
      repetition_penalty: 1.2,
      reasoning: { exclude },
    });
    expect(rawFacts).toMatchObject({ providerId: "upstream-gen", finishReason: "stop" });
  });
}
