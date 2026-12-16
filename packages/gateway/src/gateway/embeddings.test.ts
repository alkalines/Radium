import assert from "node:assert/strict";
import { test } from "bun:test";
import type { EmbeddingModelV4 } from "@ai-sdk/provider";

import type { RoutedProvider } from "./connector";
import { runEmbeddingAttempt } from "./embeddings";
import {
  EMBEDDINGS_MAX_INPUTS,
  Embeddings_RequestBody,
  type Embeddings_RequestBody_Type,
} from "./embeddings/types";
import { CompletionRequestError } from "./pipeline";
import { assertModelKind, GatewayRequestError } from "./routable";
import type { Generation } from "./usage";
import type { Database } from "platform/ports/types";

/** A fake embedding model whose vectors are derived from the input order. */
function fakeEmbeddingModel(
  implement: (values: string[]) => {
    embeddings: number[][];
    tokens?: number;
    warnings?: EmbeddingModelV4["doEmbed"] extends never ? never : unknown[];
  },
): EmbeddingModelV4 {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "embed-model",
    maxEmbeddingsPerCall: 2048,
    supportsParallelCalls: true,
    doEmbed: async ({ values }) => {
      const { embeddings, tokens, warnings } = implement(values);
      return {
        embeddings,
        usage: tokens === undefined ? undefined : { tokens },
        warnings: (warnings ?? []) as never,
      };
    },
  };
}

function fakeProvider(model: EmbeddingModelV4): RoutedProvider {
  return {
    info: { modelId: "embed-model", npm: "@ai-sdk/openai-compatible", name: "Fake" },
    connector: () => {
      throw new Error("chat connector unused");
    },
    embeddingModel: () => model,
  } as unknown as RoutedProvider;
}

function recorder() {
  const settled: Generation[] = [];
  return {
    settled,
    settle: async (generation: Generation) => {
      settled.push(generation);
    },
  };
}

test("embeddings schema bounds inputs, dimensions, and encoding", () => {
  const ok = (input: unknown) => Embeddings_RequestBody.safeParse(input).success;

  assert.equal(ok({ model: "m", input: "hello" }), true);
  assert.equal(ok({ model: "m", input: ["a", "b"] }), true);
  assert.equal(ok({ model: "m", input: Array(EMBEDDINGS_MAX_INPUTS).fill("x") }), true);
  assert.equal(ok({ model: "m", input: Array(EMBEDDINGS_MAX_INPUTS + 1).fill("x") }), false);
  assert.equal(ok({ model: "m", input: "" }), false);
  assert.equal(ok({ model: "m", input: ["a", ""] }), false);
  assert.equal(ok({ model: "m", input: [] }), false);
  assert.equal(ok({ model: "m", input: "x".repeat(100_001) }), false);
  assert.equal(ok({ model: "m", input: "a", dimensions: 0 }), false);
  assert.equal(ok({ model: "m", input: "a", dimensions: -2 }), false);
  assert.equal(ok({ model: "m", input: "a", dimensions: 1.5 }), false);
  assert.equal(ok({ model: "m", input: "a", dimensions: 256 }), true);
  assert.equal(ok({ model: "m", input: Array(11).fill("x".repeat(100_000)) }), false);
  assert.equal(ok({ model: "m", input: "a", dimensions: 8193 }), false);
  assert.equal(ok({ model: "m", input: "a", encoding_format: "base64" }), true);
  assert.equal(ok({ model: "m", input: "a", encoding_format: "float" }), true);
  assert.equal(ok({ model: "m", input: "a", encoding_format: "hex" }), false);
  assert.equal(ok({ model: "m", input: "a", user: "u-1" }), true);
  assert.equal(ok({ model: "m", input: "a", stream: true }), false);
});

test("batch embeddings return in request order and settle once on input tokens", async () => {
  const model = fakeEmbeddingModel((values) => ({
    embeddings: values.map((value, index) => [value.length, index, 0.5]),
    tokens: 42,
  }));
  const { settled, settle } = recorder();
  const request: Embeddings_RequestBody_Type = {
    model: "author/embed-model",
    input: ["a", "bb", "ccc"],
  };
  const response = await runEmbeddingAttempt(request, fakeProvider(model), settle);

  assert.equal(response.object, "list");
  assert.deepEqual(
    response.data.map((entry) => entry.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    response.data.map((entry) => entry.embedding),
    [
      [1, 0, 0.5],
      [2, 1, 0.5],
      [3, 2, 0.5],
    ],
  );
  assert.deepEqual(response.usage, { prompt_tokens: 42, total_tokens: 42 });
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.usage.prompt_tokens, 42);
  assert.equal(settled[0]!.usage.completion_tokens, 0);
  assert.equal(settled[0]!.finishReason, "stop");
});

test("base64 encoding decodes to the float vectors", async () => {
  const vectors = [
    [0.125, -0.25, 3],
    [1, 2, 3],
  ];
  const model = fakeEmbeddingModel(() => ({ embeddings: vectors, tokens: 2 }));
  const { settle } = recorder();
  const response = await runEmbeddingAttempt(
    { model: "m", input: ["a", "b"], encoding_format: "base64" },
    fakeProvider(model),
    settle,
  );
  for (const [index, entry] of response.data.entries()) {
    assert.equal(typeof entry.embedding, "string");
    const bytes = Buffer.from(entry.embedding as string, "base64");
    const decoded = vectors[index]!.map((_, offset) => bytes.readFloatLE(offset * 4));
    assert.deepEqual(decoded, vectors[index]);
  }
});

test("unhonored dimensions fail as a capability error without settling", async () => {
  const wrongSize = fakeEmbeddingModel(() => ({ embeddings: [[1, 2, 3]], tokens: 1 }));
  const warned = fakeEmbeddingModel(() => ({
    embeddings: [[1, 2]],
    tokens: 1,
    warnings: [{ type: "unsupported", feature: "dimensions" }],
  }));
  for (const model of [wrongSize, warned]) {
    const { settled, settle } = recorder();
    await assert.rejects(
      runEmbeddingAttempt({ model: "m", input: "a", dimensions: 2 }, fakeProvider(model), settle),
      (error: unknown) => error instanceof CompletionRequestError && error.capability,
    );
    assert.equal(settled.length, 0);
  }
});

test("honored dimensions serve matching vectors", async () => {
  const model = fakeEmbeddingModel(() => ({ embeddings: [[1, 2]], tokens: 1 }));
  const { settle } = recorder();
  const response = await runEmbeddingAttempt(
    { model: "m", input: "a", dimensions: 2 },
    fakeProvider(model),
    settle,
  );
  assert.deepEqual(response.data[0]!.embedding, [1, 2]);
});

test("provider capability refusal propagates without settling", async () => {
  const provider = fakeProvider(fakeEmbeddingModel(() => ({ embeddings: [[1]], tokens: 1 })));
  provider.embeddingModel = () => {
    throw new CompletionRequestError("This provider does not support embeddings.", true);
  };
  const { settled, settle } = recorder();
  await assert.rejects(
    runEmbeddingAttempt({ model: "m", input: "a" }, provider, settle),
    (error: unknown) => error instanceof CompletionRequestError && error.capability,
  );
  assert.equal(settled.length, 0);
});

function fakeDb(type: string | undefined): Database {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (type === undefined ? [] : [{ type }]),
        }),
      }),
    }),
  } as unknown as Database;
}

test("type gate refuses the wrong operation for the catalogue type", async () => {
  await assert.rejects(
    assertModelKind(fakeDb("chat"), "author/chat-model", "embedding"),
    (error: unknown) => error instanceof GatewayRequestError && error.status === 400,
  );
  await assert.rejects(
    assertModelKind(fakeDb("embedding"), "author/embed-model", "completion"),
    (error: unknown) => error instanceof GatewayRequestError && error.status === 400,
  );
  await assertModelKind(fakeDb("embedding"), "author/embed-model", "embedding");
  await assertModelKind(fakeDb("chat"), "author/chat-model", "completion");
  // Unknown slugs pass through so routing keeps answering the 404.
  await assertModelKind(fakeDb(undefined), "author/missing", "embedding");
});
