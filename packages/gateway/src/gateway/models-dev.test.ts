import assert from "node:assert/strict";
import { test } from "bun:test";

import { mapModelsDevModel, type ModelsDevModel } from "contracts/gateway/models-dev";

/** Fixture payloads mirroring the live models.dev entries the spike pinned. */
const fixtures: Array<{ model: ModelsDevModel; type: "chat" | "embedding" | "decisions" }> = [
  {
    // System One decision model: output modality signal (OpenRouter lists decisions models so).
    model: {
      id: "typesafe/jev-1.13",
      name: "Jev 1.13",
      modalities: { input: ["text", "image"], output: ["decisions"] },
    },
    type: "decisions",
  },
  {
    model: {
      id: "some-decider",
      name: "Some Decider",
      type: "decisions",
      modalities: { input: ["text"], output: ["text"] },
    },
    type: "decisions",
  },
  {
    // OpenAI's typed entry: `type: "embedding"`, output modality stays `text`.
    model: {
      id: "text-embedding-3-small",
      name: "text-embedding-3-small",
      type: "embedding",
      modalities: { input: ["text"], output: ["text"] },
    },
    type: "embedding",
  },
  {
    // Untyped entry still named for embedding.
    model: {
      id: "nomic-embed-text",
      name: "Nomic Embed Text v1.5",
      modalities: { input: ["text"], output: ["text"] },
    },
    type: "embedding",
  },
  {
    // Output-modality signal, if a future payload uses it.
    model: {
      id: "some-vector-model",
      name: "Some Vector Model",
      modalities: { input: ["text"], output: ["embedding"] },
    },
    type: "embedding",
  },
  {
    model: {
      id: "gpt-4o",
      name: "GPT-4o",
      modalities: { input: ["text", "image"], output: ["text"] },
    },
    type: "chat",
  },
  {
    model: { id: "gpt-audio", name: "GPT-Audio", type: "chat" },
    type: "chat",
  },
];

test("mapModelsDevModel classifies embedding and decisions entries by type, modality, and name signals", () => {
  for (const { model, type } of fixtures) {
    assert.equal(mapModelsDevModel("openai", model).global.type, type, model.id);
  }
});
