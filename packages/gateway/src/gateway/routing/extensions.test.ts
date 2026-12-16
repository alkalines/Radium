import { describe, expect, test } from "bun:test";
import { decideFailure, type FailureDecision, type UpstreamFailure } from "./failures";
import { modelFallbackEligible, RoutingError, routeWithFailover } from "./execute";
import { ProviderPreferences, requestedWireParameters, routingOptions } from "./extensions";
import { applyRoutingPreferences, routingPreferencesFromRequest } from "./preferences";
import type { SelectionCandidate } from "./selection";
import { DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";
import type { Kv } from "platform/ports/kv";
import type { GatewayDeps } from "../../deps";
import type { RoutingPlan } from "./state";

function offer(provider: string, overrides: Partial<SelectionCandidate> = {}): SelectionCandidate {
  return { provider, priority: 0, weight: 1, ...overrides };
}

const cheapPricing = {
  input: "0.000001",
  output: "0.000002",
  cache_read: "0.0000001",
  cache_write: "0.000001",
};

describe("routing extension schemas", () => {
  test("ProviderPreferences accepts require_parameters and per-unit max_price ceilings", () => {
    const parsed = ProviderPreferences.safeParse({
      require_parameters: true,
      allow_fallbacks: false,
      max_price: { prompt: "0.000001", completion: 0.000002, input_cache_read: "0.0000001" },
    });
    expect(parsed.success).toBe(true);
  });

  test("ProviderPreferences rejects negative, malformed and unknown price controls", () => {
    expect(ProviderPreferences.safeParse({ max_price: { prompt: -1 } }).success).toBe(false);
    expect(ProviderPreferences.safeParse({ max_price: { prompt: "-1" } }).success).toBe(false);
    expect(ProviderPreferences.safeParse({ max_price: { prompt: "soon" } }).success).toBe(false);
    expect(ProviderPreferences.safeParse({ zdr: true }).success).toBe(false);
  });
});

describe("requestedWireParameters", () => {
  test("maps Chat Completions wire fields to offer supported_parameters names", () => {
    const parameters = requestedWireParameters({
      temperature: 0.5,
      max_completion_tokens: 128,
      stop: ["end"],
      tools: [{ type: "function", function: { name: "lookup" } }],
      response_format: { type: "json_schema", json_schema: { name: "answer" } },
      min_p: 0.1,
      verbosity: "low",
    }).sort();
    expect(parameters).toEqual([
      "max_tokens",
      "min_p",
      "response_format",
      "stop",
      "structured_outputs",
      "temperature",
      "tools",
      "verbosity",
    ]);
  });

  test("maps nested Interactions generation_config and Responses text fields", () => {
    expect(
      requestedWireParameters({
        generation_config: { temperature: 0.5, stop_sequences: ["end"], max_output_tokens: 64 },
      }).sort(),
    ).toEqual(["max_tokens", "stop", "temperature"]);
    expect(
      requestedWireParameters({
        text: { verbosity: "high", format: { type: "json_schema" } },
      }).sort(),
    ).toEqual(["response_format", "structured_outputs", "verbosity"]);
  });

  test("maps Anthropic tool_choice parallel control and ignores absent fields", () => {
    expect(
      requestedWireParameters({
        tool_choice: { type: "auto", disable_parallel_tool_use: true },
      }).sort(),
    ).toEqual(["parallel_tool_calls", "tool_choice"]);
    expect(requestedWireParameters({ model: "m", messages: [] })).toEqual([]);
    expect(requestedWireParameters({ temperature: null })).toEqual([]);
    expect(requestedWireParameters("not a request")).toEqual([]);
  });

  test("maps Anthropic output_config format and Google thinking_level", () => {
    expect(
      requestedWireParameters({
        output_config: { format: { type: "json_schema", schema: { type: "object" } } },
      }).sort(),
    ).toEqual(["response_format", "structured_outputs"]);
    expect(
      requestedWireParameters({
        generation_config: { thinking_config: { thinking_level: "high" } },
      }),
    ).toEqual(["reasoning"]);
  });

  test("maps every reasoning spelling on every surface to reasoning", () => {
    const cases: unknown[] = [
      { reasoning: { effort: "high" } },
      { reasoning_effort: "high" },
      { thinking: { type: "enabled", budget_tokens: 128 } },
      { reasoning: { exclude: false } },
      { output_config: { effort: "high" } },
      { generation_config: { thinking_level: "high" } },
      { generation_config: { thinking_config: { thinking_budget: 128 } } },
    ];
    for (const wireRequest of cases) {
      expect(requestedWireParameters(wireRequest)).toContain("reasoning");
    }
  });
});

describe("routingOptions", () => {
  test("a plain provider slug stays a hard pin without fallbacks", () => {
    const options = routingOptions({ provider: "b" });
    expect(options.preferences).toEqual({ only: ["b"], allowFallbacks: false });
    expect(options.models).toBeUndefined();
  });

  test("normalizes models, derived required parameters and max_price ceilings", () => {
    const options = routingOptions({
      provider: {
        require_parameters: true,
        allow_fallbacks: false,
        max_price: { prompt: "0.000001", completion: 0.000002 },
      },
      models: ["fallback-model"],
      temperature: 0.5,
      tools: [{ type: "function", function: { name: "lookup" } }],
    });
    expect(options.models).toEqual(["fallback-model"]);
    expect(options.preferences.allowFallbacks).toBe(false);
    expect(options.preferences.requireParameters).toBe(true);
    expect([...(options.preferences.requiredParameters ?? [])].sort()).toEqual([
      "temperature",
      "tools",
    ]);
    expect(options.preferences.maxPrice).toEqual({ prompt: 0.000001, completion: 0.000002 });
  });

  test("without require_parameters the derived set is not enforced", () => {
    const options = routingOptions({ provider: { max_price: { prompt: 1 } }, temperature: 0.5 });
    expect(options.preferences.requireParameters).toBeUndefined();
    expect(options.preferences.requiredParameters).toBeUndefined();
    expect(options.preferences.maxPrice).toEqual({ prompt: 1 });
  });

  test("caps fallback models and fails closed on a non-finite ceiling", () => {
    const many = Array.from({ length: 15 }, (_unused, index) => "model-" + index);
    expect(routingOptions({ models: many }).models).toHaveLength(10);
    const preferences = routingPreferencesFromRequest({ max_price: { prompt: "1e999" } });
    expect(Number.isNaN(preferences.maxPrice?.prompt)).toBe(true);
    expect(
      applyRoutingPreferences([offer("a", { pricing: cheapPricing })], preferences, new Map()),
    ).toEqual([]);
  });
});

describe("require_parameters and max_price selection filters", () => {
  test("require_parameters keeps only offers supporting every requested parameter", () => {
    const candidates = [
      offer("a", { supportedParameters: ["temperature", "tools", "seed"] }),
      offer("b", { supportedParameters: ["temperature"] }),
      offer("c"),
    ];
    const preferences = routingPreferencesFromRequest({ require_parameters: true }, [
      "temperature",
      "tools",
    ]);
    expect(
      applyRoutingPreferences(candidates, preferences, new Map()).map((c) => c.provider),
    ).toEqual(["a"]);
    expect(
      applyRoutingPreferences(candidates, { allowFallbacks: true }, new Map()).map(
        (c) => c.provider,
      ),
    ).toEqual(["a", "b", "c"]);
  });

  test("max_price enforces per-million prompt and completion ceilings, boundary inclusive", () => {
    const candidates = [
      offer("a", { pricing: cheapPricing }),
      offer("b", { pricing: { ...cheapPricing, input: "0.00001" } }),
      offer("c", { pricing: { ...cheapPricing, output: "0.00001" } }),
      offer("d"),
      offer("e", { pricing: { ...cheapPricing, input: "soon" } }),
    ];
    const preferences = routingPreferencesFromRequest({
      max_price: { prompt: "1", completion: 2 },
    });
    expect(
      applyRoutingPreferences(candidates, preferences, new Map()).map((c) => c.provider),
    ).toEqual(["a"]);
  });

  test("cache ceilings use the matching per-token rates, including the hourly write rate", () => {
    const candidates = [
      offer("a", { pricing: cheapPricing }),
      offer("b", { pricing: { ...cheapPricing, cache_read: "0.000001" } }),
      offer("c", { pricing: { ...cheapPricing, cache_write_1h: "0.000002" } }),
    ];
    const preferences = routingPreferencesFromRequest({
      max_price: { input_cache_read: "0.5", input_cache_write: "1.5" },
    });
    expect(
      applyRoutingPreferences(candidates, preferences, new Map()).map((c) => c.provider),
    ).toEqual(["a"]);
  });

  test("ceilings without an offer counterpart fail closed for every offer", () => {
    const candidates = [
      offer("a", { pricing: cheapPricing }),
      offer("b", { pricing: cheapPricing }),
    ];
    const preferences = routingPreferencesFromRequest({ max_price: { request: 1 } });
    expect(applyRoutingPreferences(candidates, preferences, new Map())).toEqual([]);
  });

  test("filters compose with order and allow_fallbacks: false", () => {
    const candidates = [
      offer("a", { supportedParameters: ["temperature"], pricing: cheapPricing }),
      offer("b", { supportedParameters: ["temperature", "tools"], pricing: cheapPricing }),
      offer("c", { supportedParameters: ["temperature", "tools"], pricing: cheapPricing }),
    ];
    const preferences = routingPreferencesFromRequest(
      {
        order: ["b", "a"],
        allow_fallbacks: false,
        require_parameters: true,
        max_price: { prompt: "1" },
      },
      ["temperature", "tools"],
    );
    expect(
      applyRoutingPreferences(candidates, preferences, new Map()).map((c) => c.provider),
    ).toEqual(["b"]);
  });

  test("blank catalogue prices are unknown under max_price, never zero", () => {
    const candidates = [
      offer("a", { pricing: cheapPricing }),
      offer("b", { pricing: { ...cheapPricing, input: "" } }),
      offer("c", { pricing: { ...cheapPricing, output: "  " } }),
    ];
    const preferences = routingPreferencesFromRequest({ max_price: { prompt: 0, completion: 0 } });
    expect(applyRoutingPreferences(candidates, preferences, new Map())).toEqual([]);
    const generous = routingPreferencesFromRequest({ max_price: { prompt: 100, completion: 100 } });
    expect(applyRoutingPreferences(candidates, generous, new Map()).map((c) => c.provider)).toEqual(
      ["a"],
    );
  });

  test("context-tier rates must also satisfy max_price ceilings", () => {
    const candidates = [
      offer("a", {
        pricing: {
          ...cheapPricing,
          tiers: [{ context: 200_000, ...cheapPricing }],
        },
      }),
      offer("b", {
        pricing: {
          ...cheapPricing,
          tiers: [{ context: 200_000, ...cheapPricing, input: "0.00001" }],
        },
      }),
      offer("c", {
        pricing: {
          ...cheapPricing,
          tiers: [{ context: 200_000, input: cheapPricing.input, output: cheapPricing.output }],
        },
      }),
    ];
    const preferences = routingPreferencesFromRequest({
      max_price: { prompt: "1", completion: "2", input_cache_read: "0.5" },
    });
    expect(
      applyRoutingPreferences(candidates, preferences, new Map()).map((c) => c.provider),
    ).toEqual(["a"]);
  });

  test("a provider pin preserves all of its eligible engine offers", () => {
    const candidates = [
      offer("local", { id: "local~a" }),
      offer("local", { id: "local~b" }),
      offer("other"),
    ];
    const pinned = applyRoutingPreferences(
      candidates,
      routingPreferencesFromRequest("local"),
      new Map(),
    );
    expect(pinned.map((candidate) => candidate.id)).toEqual(["local~a", "local~b"]);
  });

  test("allow_fallbacks: false without order keeps only the best candidate", () => {
    const candidates = [
      offer("a", { priority: 1 }),
      offer("b", { priority: 10 }),
      offer("c", { priority: 10 }),
    ];
    const preferences = routingPreferencesFromRequest({ allow_fallbacks: false });
    expect(
      applyRoutingPreferences(candidates, preferences, new Map()).map((c) => c.provider),
    ).toEqual(["b"]);
    const sorted = routingPreferencesFromRequest({ allow_fallbacks: false, sort: "price" });
    const metrics = new Map([
      ["a", { price: 1 }],
      ["b", { price: 5 }],
      ["c", { price: 3 }],
    ]);
    expect(applyRoutingPreferences(candidates, sorted, metrics).map((c) => c.provider)).toEqual([
      "a",
    ]);
  });
});

describe("model fallback safety", () => {
  const now = 1_700_000_000_000;
  const failure = (overrides: Partial<UpstreamFailure>): UpstreamFailure => ({
    kind: "http",
    status: 503,
    message: "upstream unavailable",
    outputStarted: false,
    ...overrides,
  });

  test("retryable exhausted failures may fall back to the next model", () => {
    const transient = failure({ status: 503 });
    expect(modelFallbackEligible(transient, decideFailure(transient, [], now))).toBe(true);
    const transport = failure({ kind: "transport", status: undefined });
    expect(modelFallbackEligible(transport, decideFailure(transport, [], now))).toBe(true);
    const capability = failure({
      status: 400,
      capability: true,
      message: "provider cannot serve this request shape",
    });
    expect(modelFallbackEligible(capability, decideFailure(capability, [], now))).toBe(true);
    const modelGone = failure({ status: 404, body: "model_not_found" });
    expect(modelFallbackEligible(modelGone, decideFailure(modelGone, [], now))).toBe(true);
  });

  test("invalid requests, aborts and emitted output never fall back", () => {
    const invalid = failure({ status: 400, message: "bad request" });
    expect(modelFallbackEligible(invalid, decideFailure(invalid, [], now))).toBe(false);
    const unprocessable = failure({ status: 422 });
    expect(modelFallbackEligible(unprocessable, decideFailure(unprocessable, [], now))).toBe(false);
    const aborted = failure({ kind: "aborted", status: undefined });
    expect(modelFallbackEligible(aborted, decideFailure(aborted, [], now))).toBe(false);
    const emitted = failure({ status: 503, outputStarted: true });
    expect(modelFallbackEligible(emitted, decideFailure(emitted, [], now))).toBe(false);
  });

  test("explicit guards hold even when a decision says continue or stop", () => {
    const continueDecision: FailureDecision = {
      credentialScope: false,
      forceCooldown: false,
      action: "continue",
      retryRound: true,
      rebindOnQuota: false,
    };
    const stopDecision: FailureDecision = { ...continueDecision, action: "stop" };
    expect(modelFallbackEligible(failure({ outputStarted: true }), continueDecision)).toBe(false);
    expect(modelFallbackEligible(failure({ kind: "aborted" }), continueDecision)).toBe(false);
    expect(modelFallbackEligible(failure({ status: 503 }), stopDecision)).toBe(false);
  });

  test("RoutingError carries the flag and defaults it off", () => {
    expect(new RoutingError("nope", 503).canFallbackModel).toBe(false);
    expect(
      new RoutingError("nope", 503, undefined, "a", undefined, undefined, true).canFallbackModel,
    ).toBe(true);
  });

  test("no attempt made (all cooling) still allows the next model", async () => {
    const kv = {
      command: async (...args: unknown[]) => (args[1] as string[]).map(() => null),
    } as unknown as Kv;
    const plan = {
      workspaceId: "workspace-1",
      ownerId: "owner-1",
      model: "primary",
      settings: { ...DEFAULT_ROUTING_SETTINGS, requestRetry: 0 },
      providers: [],
      preferred: [],
    } as unknown as RoutingPlan;
    const deps = { kv } as unknown as GatewayDeps;
    let caught: unknown;
    try {
      await routeWithFailover(deps, { plan }, async () => {
        throw new Error("attempt must not run");
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RoutingError);
    expect(caught).toMatchObject({ canFallbackModel: true });
  });
});
