import { describe, expect, test } from "bun:test";
import { NoSuchModelError } from "@ai-sdk/provider";

import { createRadiumLocalAiProvider } from "./local-ai-provider";

const provider = () =>
  createRadiumLocalAiProvider({
    name: "Radium Local AI",
    apiKey: "local",
    offers: [
      { upstreamModelId: "model-a", endpoint: "http://127.0.0.1:11434/v1" },
      { upstreamModelId: "model-b", endpoint: "http://127.0.0.1:8000/v1" },
    ],
  });

describe("Radium Local AI custom provider", () => {
  test("dispatches each routed upstream id to a language model for that engine", () => {
    const local = provider();
    expect(local.specificationVersion).toBe("v4");

    const modelA = local.languageModel("model-a");
    expect(modelA.modelId).toBe("model-a");

    const modelB = local.languageModel("model-b");
    expect(modelB.modelId).toBe("model-b");
  });

  test("an unrouted upstream id is a NoSuchModelError, never a call to the wrong engine", () => {
    const local = provider();
    expect(() => local.languageModel("model-c")).toThrow(NoSuchModelError);
    expect(() => local.embeddingModel("model-c")).toThrow(NoSuchModelError);
  });

  test("embedding and image models delegate through the same offer endpoint", () => {
    const local = provider();
    expect(local.embeddingModel("model-a").modelId).toBe("model-a");
    expect(local.imageModel("model-b").modelId).toBe("model-b");
  });
});
