import assert from "node:assert/strict";
import { test } from "bun:test";
import { InvalidArgumentError } from "ai";
import type {
  Experimental_DecisionModelV4,
  Experimental_ExtractionModelV4,
} from "@ai-sdk/provider";

import type { RoutedProvider } from "./connector";
import {
  createOpenRouterDecisionModel,
  createOpenRouterExtractionModel,
  openRouterDecisionsBaseURL,
} from "./decisions/openrouter-models";
import { runDecisionsAttempt, runExtractionsAttempt } from "./decisions/service";
import { translateFields, translateState } from "./decisions/translate";
import { Decisions_RequestBody, Extractions_RequestBody } from "./decisions/types";
import { CompletionRequestError } from "./pipeline";
import type { Generation } from "./usage";

function fakeDecisionProvider(
  model: Experimental_DecisionModelV4,
  npm = "@ai-sdk/openai",
): RoutedProvider {
  return {
    info: { modelId: "dec-model", npm, name: "Fake", slug: "fake" },
    decisionModel: () => model,
    extractionModel: () => {
      throw new Error("extraction unused");
    },
  } as unknown as RoutedProvider;
}

function fakeExtractionProvider(
  model: Experimental_ExtractionModelV4,
  npm = "@ai-sdk/openai",
): RoutedProvider {
  return {
    info: { modelId: "dec-model", npm, name: "Fake", slug: "fake" },
    extractionModel: () => model,
    decisionModel: () => {
      throw new Error("decision unused");
    },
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

test("decisions schema bounds keys, counts, and envelope fields", () => {
  const base = {
    model: "typesafe/jev-1.13",
    state: "ticket",
    questions: { is_bug: { type: "noul" } },
  };
  assert.equal(Decisions_RequestBody.safeParse(base).success, true);
  assert.equal(
    Decisions_RequestBody.safeParse({ ...base, questions: { "bad key!": { type: "noul" } } })
      .success,
    false,
  );
  assert.equal(
    Decisions_RequestBody.safeParse({
      ...base,
      questions: Object.fromEntries(
        Array.from({ length: 101 }, (_, index) => [`q${index}`, { type: "noul" }]),
      ),
    }).success,
    false,
  );
  assert.equal(Decisions_RequestBody.safeParse({ ...base, surprise: true }).success, false);
  assert.equal(
    Decisions_RequestBody.safeParse({
      ...base,
      questions: { team: { type: "choice" } },
    }).success,
    false,
  );
  assert.equal(
    Extractions_RequestBody.safeParse({
      model: "cloudflare/clairic",
      state: "invoice",
      reference_date: "28-10-2026",
      fields: { total: { type: "number" } },
    }).success,
    false,
  );
  assert.equal(
    Extractions_RequestBody.safeParse({
      model: "cloudflare/clairic",
      state: "invoice",
      reference_date: "2026-10-28",
      fields: { days: { type: "estimate", min: 0, max: 120 } },
    }).success,
    true,
  );
});

test("decisions attempt returns typed answers and refusals verbatim, settling once with reported cost", async () => {
  let calls = 0;
  const model: Experimental_DecisionModelV4 = {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "dec-model",
    supportedQuestionTypes: ["boolean", "choice", "score", "box"],
    doDecide: async ({ questions }) => {
      calls++;
      assert.deepEqual(Object.keys(questions).sort(), ["is_bug", "other", "team", "urgency"]);
      return {
        answers: {
          is_bug: { type: "boolean", probability: 0.96 },
          team: {
            type: "choice",
            choice: "payments",
            probabilities: { payments: 0.84, frontend: 0.16 },
          },
          urgency: { type: "score", score: 1.99, probabilities: { "2": 0.99, "0": 0.01 } },
          other: { type: "refusal" },
        },
        usage: { inputTokens: 476, outputTokens: 70 },
        warnings: [],
        providerMetadata: {
          openrouter: {
            provider: "TypeSafe",
            answers: { team: { confidence: 0.75 } },
            usage: { cost: 0.00002 },
          },
        },
        response: { id: "gen-dec-1", modelId: "typesafe/jev-1.13-20260917" },
      };
    },
  };
  const { settled, settle } = recorder();
  const response = await runDecisionsAttempt(
    {
      model: "typesafe/jev-1.13",
      state: { ticket: "checkout blank" },
      questions: {
        is_bug: { type: "noul", instructions: "Is this a defect?" },
        team: {
          type: "choice",
          instructions: "Which team?",
          criteria: { payments: "Billing", frontend: "Rendering" },
        },
        urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "mid", "high"] },
        other: { type: "box", instructions: "Find the button" },
      },
    },
    fakeDecisionProvider(model),
    settle,
  );

  assert.equal(calls, 1);
  assert.deepEqual(response.answers.is_bug, { type: "noul", noul: 0.96 });
  assert.deepEqual(response.answers.team, {
    type: "choice",
    choice: "payments",
    probabilities: { payments: 0.84, frontend: 0.16 },
    confidence: 0.75,
  });
  assert.deepEqual(response.answers.other, { type: "refusal" });
  assert.equal(response.provider, "TypeSafe");
  assert.equal(response.usage.cost, 0.00002);
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.usage.prompt_tokens, 476);
  assert.equal(settled[0]!.usage.completion_tokens, 70);
  assert.equal(settled[0]!.reportedCost, 0.00002);
});

test("unsupported question types are capability errors before dispatch", async () => {
  let calls = 0;
  const model: Experimental_DecisionModelV4 = {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "dec-model",
    supportedQuestionTypes: ["boolean", "choice"],
    doDecide: async () => {
      calls++;
      throw new Error("must not be called");
    },
  };
  const { settled, settle } = recorder();
  await assert.rejects(
    runDecisionsAttempt(
      {
        model: "author/decider",
        state: "x",
        questions: { frame: { type: "box", instructions: "locate it" } },
      },
      fakeDecisionProvider(model),
      settle,
    ),
    (error: unknown) => error instanceof CompletionRequestError && error.capability,
  );
  assert.equal(calls, 0);
  assert.equal(settled.length, 0);
});

test("extractions attempt maps spans to code-point offsets and settles", async () => {
  const model: Experimental_ExtractionModelV4 = {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "dec-model",
    supportedFieldTypes: ["text", "number", "list"],
    doExtract: async () => ({
      answers: {
        invoice_number: {
          type: "text",
          value: "INV-2291",
          confidence: 1,
          source: { type: "text", part: 0, start: 3, end: 11 },
        },
        missing: { type: "text", value: null, guess: "INV-2291" },
      },
      usage: { inputTokens: 61, outputTokens: 0 },
      warnings: [],
    }),
  };
  const { settled, settle } = recorder();
  const response = await runExtractionsAttempt(
    {
      model: "author/extract",
      state: "😀 INV-2291 paid",
      fields: {
        invoice_number: { type: "text" },
        missing: { type: "text" },
      },
    },
    fakeExtractionProvider(model),
    settle,
  );
  // UTF-16 offsets [3, 11) into "😀 INV-2291..." are code-point offsets [2, 10).
  assert.deepEqual(response.answers.invoice_number?.span, [2, 10]);
  assert.deepEqual(response.answers.missing, {
    type: "text",
    value: null,
    guess: "INV-2291",
  });
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.usage.prompt_tokens, 61);
});

test("estimate fields are capability errors on providers without them", async () => {
  let calls = 0;
  const model: Experimental_ExtractionModelV4 = {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "dec-model",
    supportedFieldTypes: ["text"],
    doExtract: async () => {
      calls++;
      throw new Error("must not be called");
    },
  };
  const { settled, settle } = recorder();
  await assert.rejects(
    runExtractionsAttempt(
      {
        model: "author/extract",
        state: "paid in 30 days",
        fields: { days: { type: "estimate", min: 0, max: 120 } },
      },
      fakeExtractionProvider(model),
      settle,
    ),
    (error: unknown) => error instanceof CompletionRequestError && error.capability,
  );
  assert.equal(calls, 0);
  assert.equal(settled.length, 0);
});

test("state translation expands asset references for native providers only", () => {
  const assets = { screenshot: { format: "png", data_base64: "aGVsbG8=" } };
  const expanded = translateState("screenshot", assets, true);
  assert.equal(expanded[0]?.type, "file");
  const kept = translateState("screenshot", assets, false);
  assert.deepEqual(kept, [{ type: "text", text: "screenshot" }]);
  assert.deepEqual(translateState({ ticket: "x" }, undefined, true), [
    { type: "json", value: { ticket: "x" } },
  ]);
});

test("OpenRouter alpha origin derivation", () => {
  assert.equal(openRouterDecisionsBaseURL({ apiKey: "k" }), "https://openrouter.ai/api/alpha");
  assert.equal(
    openRouterDecisionsBaseURL({ apiKey: "k", baseURL: "https://openrouter.ai/api/v1" }),
    "https://openrouter.ai/api/alpha",
  );
  assert.equal(
    openRouterDecisionsBaseURL({
      apiKey: "k",
      baseURL: "https://proxy.example.com/openrouter",
      decisionsBaseURL: "https://proxy.example.com/openrouter-alpha/",
    }),
    "https://proxy.example.com/openrouter-alpha",
  );
  assert.throws(() =>
    openRouterDecisionsBaseURL({ apiKey: "k", baseURL: "https://proxy.example.com/openrouter" }),
  );
});

test("OpenRouter decision model converts boolean questions and preserves refusals and boxes", async () => {
  const bodies: unknown[] = [];
  const model = createOpenRouterDecisionModel("typesafe/jev-1.13", {
    apiKey: "k",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: "gen-dec-9",
        model: "typesafe/jev-1.13-20260917",
        provider: "TypeSafe",
        answers: {
          is_bug: { type: "noul", noul: 0.96 },
          frame: { type: "box", box: { top: 0.1, bottom: 0.4, left: 0.2, right: 0.5 } },
          other: { type: "refusal" },
        },
        usage: { input_tokens: 10, output_tokens: 3, cost: 0.000001 },
      });
    },
  });
  const result = await model.doDecide({
    state: [{ type: "text", text: "ticket" }],
    questions: {
      is_bug: { type: "boolean", instructions: "defect?" },
      frame: { type: "box", instructions: "find pay button" },
      other: { type: "choice", instructions: "which?", criteria: { a: "A" } },
    },
  });
  const body = bodies[0] as {
    state: unknown;
    questions: Record<string, { type: string }>;
  };
  assert.equal(body.state, "ticket");
  assert.equal(body.questions.is_bug?.type, "noul");
  assert.deepEqual(result.answers.is_bug, { type: "boolean", probability: 0.96 });
  assert.deepEqual(result.answers.other, { type: "refusal" });
  assert.equal(result.answers.frame?.type, "box");
  assert.equal(result.usage?.inputTokens, 10);
});

test("OpenRouter extraction model serves estimate distributions", async () => {
  const bodies: unknown[] = [];
  const model = createOpenRouterExtractionModel("cloudflare/clairic", {
    apiKey: "k",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: "gen-dec-10",
        model: "cloudflare/clairic",
        provider: "Cloudflare",
        truncated: false,
        answers: {
          days_to_pay: {
            type: "estimate",
            value: 30,
            mean: 29.5,
            median: 30,
            p10: 21,
            p90: 38,
          },
        },
        usage: { input_tokens: 655, output_tokens: 0, cost: 0.0000655, passes: 3 },
      });
    },
  });
  const { settled, settle } = recorder();
  const response = await runExtractionsAttempt(
    {
      model: "cloudflare/clairic",
      state: "net 30",
      fields: { days_to_pay: { type: "estimate", min: 0, max: 120, step: 1 } },
    },
    fakeExtractionProvider(model, "@openrouter/ai-sdk-provider"),
    settle,
  );
  const body = bodies[0] as { fields: Record<string, { type: string }> };
  assert.equal(body.fields.days_to_pay?.type, "estimate");
  assert.equal(response.answers.days_to_pay?.type, "estimate");
  assert.equal(response.answers.days_to_pay?.value, 30);
  assert.equal(response.answers.days_to_pay?.mean, 29.5);
  assert.equal(response.usage.cost, 0.0000655);
  assert.equal(settled[0]!.reportedCost, 0.0000655);
});

test("extraction fields forward unit and null_threshold for every field type", () => {
  const fields = translateFields({
    name: { type: "text", unit: "chars", null_threshold: 0.5 },
    when: { type: "date", unit: "day", null_threshold: 0.25 },
    amount: { type: "number", integer: true, null_threshold: 0.1 },
    tags: { type: "list", items: "text", unit: "items", null_threshold: 0.75 },
  });
  assert.equal(fields.name?.unit, "chars");
  assert.equal(fields.name?.null_threshold, 0.5);
  assert.equal(fields.when?.unit, "day");
  assert.equal(fields.when?.null_threshold, 0.25);
  assert.equal(fields.amount?.null_threshold, 0.1);
  assert.equal(fields.tags?.unit, "items");
  assert.equal(fields.tags?.null_threshold, 0.75);
});

test("InvalidArgumentError from a decision model maps to a capability error", async () => {
  const model: Experimental_DecisionModelV4 = {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "dec-model",
    supportedQuestionTypes: ["boolean"],
    doDecide: async () => {
      throw new InvalidArgumentError({ parameter: "state", value: "x", message: "bad state" });
    },
  };
  const { settled, settle } = recorder();
  await assert.rejects(
    runDecisionsAttempt(
      { model: "m", state: "x", questions: { q: { type: "noul" } } },
      fakeDecisionProvider(model),
      settle,
    ),
    (error: unknown) => error instanceof CompletionRequestError && error.capability,
  );
  assert.equal(settled.length, 0);
});

test("box questions may omit instructions and state media URLs are SSRF-guarded", () => {
  assert.equal(
    Decisions_RequestBody.safeParse({
      model: "m",
      state: "x",
      questions: { q: { type: "box" } },
    }).success,
    true,
  );
  assert.throws(
    () =>
      translateState(
        [{ type: "image_url", image_url: { url: "http://127.0.0.1/x.png" } }],
        undefined,
        true,
      ),
    CompletionRequestError,
  );
});
