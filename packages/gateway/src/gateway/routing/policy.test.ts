import { describe, expect, test } from "bun:test";
import { COOLDOWN, decideFailure, nextCooldown, type UpstreamFailure } from "./failures";
import { applyRoutingPreferences, routingPreferencesFromRequest } from "./preferences";
import {
  highestPriorityTier,
  loadedSubset,
  pickFromTier,
  providersForServiceTier,
  type SelectionCursor,
} from "./selection";
import { clientSessionId, extractRoutingSession, type RoutingSession } from "./session";
import { pickTarget, targetKey, type RoutingPlan } from "./state";
import { LOCAL_AI_LOADED_FRESH_MS, localAiLoadedKey } from "contracts/local-ai/contract";
import {
  DEFAULT_PROVIDER_ROUTING,
  DEFAULT_ROUTING_SETTINGS,
  type RoutingSettings,
} from "contracts/routing/settings";
import type { Kv } from "platform/ports/kv";
import type { ChatCompletions_RequestBody_Type } from "../openai/types";
import type { ProviderPricing } from "contracts/gateway/provider";

const NOW = 1_000_000;

function failure(status: number, body = "", headers: Record<string, string> = {}): UpstreamFailure {
  return { kind: "http", status, message: `HTTP ${status}`, body, headers, outputStarted: false };
}

function candidate(provider: string, priority = 0, weight = 1) {
  return { provider, priority, weight };
}

describe("service tier routing", () => {
  test("filters unsupported tiers and sorts using their quotes, not default prices", () => {
    const providers = providersForServiceTier(
      [
        {
          provider: "a",
          priority: 0,
          weight: 1,
          pricing: { input: "1", output: "1" },
          service_tiers: [{ id: "priority", pricing: { input: "9", output: "9" } }],
        },
        {
          provider: "b",
          priority: 0,
          weight: 1,
          pricing: { input: "8", output: "8" },
          service_tiers: [{ id: "priority", pricing: { input: "2", output: "2" } }],
        },
        {
          provider: "c",
          priority: 0,
          weight: 1,
          pricing: { input: "0", output: "0" },
          service_tiers: [],
        },
      ],
      "priority",
    );
    expect(providers.map((provider) => provider.provider)).toEqual(["a", "b"]);
    const metrics = new Map(
      providers.map((provider) => [
        provider.provider,
        {
          price: Number(provider.quote!.input) + Number(provider.quote!.output),
        },
      ]),
    );
    const ranked = applyRoutingPreferences(
      providers,
      { allowFallbacks: true, sort: "price" },
      metrics,
    );
    expect(highestPriorityTier(ranked).map((provider) => provider.provider)).toEqual(["b"]);
    expect(
      applyRoutingPreferences(ranked, { only: ["a"], allowFallbacks: false }, metrics).map(
        (p) => p.provider,
      ),
    ).toEqual(["a"]);
  });

  test("an advertised tier without a price remains unknown rather than using default pricing", () => {
    const [provider] = providersForServiceTier(
      [{ pricing: { input: "1", output: "1" }, service_tiers: [{ id: "flex" }] }],
      "flex",
    );
    expect(provider!.quote).toBeUndefined();
  });

  test("modes choose their own snapshot, inherit base, and respect explicit tiers", () => {
    const base: ProviderPricing = {
      input: "1",
      output: "2",
      tiers: [{ context: 200_000, input: "2", output: "4" }],
    };
    const priority: ProviderPricing = { input: "3", output: "4" };
    const provider = {
      pricing: base,
      service_tiers: [
        { id: "default" },
        { id: "priority", pricing: priority },
        { id: "flex", pricing: { input: "0.5", output: "1" } },
      ],
      inference_modes: [
        { id: "fast", provider_body: { service_tier: "priority" }, pricing: priority },
        { id: "pro", provider_body: { reasoning: { mode: "pro" as const } } },
      ],
    };
    expect(providersForServiceTier([provider], undefined, "fast")[0]).toMatchObject({
      quote: priority,
      inferenceMode: { id: "fast" },
    });
    expect(providersForServiceTier([provider], undefined, "pro")[0]!.quote).toEqual(base);
    expect(providersForServiceTier([provider], "default", "fast")[0]!.quote).toEqual(base);
    expect(providersForServiceTier([provider], "flex", "fast")[0]!.quote).toEqual({
      input: "0.5",
      output: "1",
    });
    expect(providersForServiceTier([provider], "default")[0]!.quote).toEqual(base);
    expect(providersForServiceTier([{ pricing: base }], undefined, "pro")).toEqual([]);
    expect(providersForServiceTier([{ pricing: base }], "default")[0]!.quote).toEqual(base);
  });

  test("Anthropic speed selects priority and its mode price", () => {
    const base = { input: "1", output: "2" };
    const fast = { input: "5", output: "6" };
    const provider = {
      pricing: base,
      service_tiers: [{ id: "priority", pricing: fast }],
      inference_modes: [
        {
          id: "fast",
          pricing: fast,
          provider_body: { speed: "fast" as const },
          provider_headers: { "anthropic-beta": "fast-mode-2026-02-01" },
        },
      ],
    };
    expect(providersForServiceTier([provider], undefined, "fast")[0]!.quote).toEqual(fast);
    expect(providersForServiceTier([provider], "default", "fast")[0]!.quote).toEqual(base);
  });
});

describe("selection strategies", () => {
  test("only the highest priority tier is eligible", () => {
    const tier = highestPriorityTier([candidate("b"), candidate("c", 5), candidate("a", 5)]);
    expect(tier.map((entry) => entry.provider)).toEqual(["a", "c"]);
  });

  test("round-robin continues after the last pick when the tier shrinks", () => {
    let cursor: SelectionCursor = { weighted: [] };
    const picks: string[] = [];
    for (const tier of [
      ["a", "b", "c"],
      ["a", "b", "c"],
      ["a", "c"],
      ["a", "b", "c"],
    ]) {
      const result = pickFromTier(
        "round-robin",
        tier.map((slug) => candidate(slug)),
        cursor,
      )!;
      picks.push(result.picked.provider);
      cursor = result.cursor;
    }
    // "b" was excluded on the third pick, so rotation moves on to "c" instead of re-seating.
    expect(picks).toEqual(["a", "b", "c", "a"]);
  });

  test("smooth weighted round-robin interleaves by weight and skips zero weights", () => {
    let cursor: SelectionCursor = { weighted: [] };
    const tier = [
      candidate("a", 0, 5),
      candidate("b", 0, 1),
      candidate("c", 0, 1),
      candidate("d", 0, 0),
    ];
    const picks: string[] = [];
    for (let index = 0; index < 7; index++) {
      const result = pickFromTier("weighted-round-robin", tier, cursor)!;
      picks.push(result.picked.provider);
      cursor = result.cursor;
    }
    expect(picks).toEqual(["a", "a", "b", "a", "c", "a", "a"]);
  });

  test("fill-first stays on the first provider", () => {
    const tier = [candidate("a"), candidate("b")];
    expect(pickFromTier("fill-first", tier, { weighted: [] })!.picked.provider).toBe("a");
  });

  test("loadedSubset returns only loaded members, preserving tier order", () => {
    const tier = [candidate("c"), candidate("a"), candidate("b")];
    expect(loadedSubset(tier, new Set(["b", "c"]))).toEqual([tier[0]!, tier[2]!]);
  });

  test("loadedSubset is neutral when no member is loaded", () => {
    const tier = [candidate("c"), candidate("a"), candidate("b")];
    const subset = loadedSubset(tier, new Set(["unrelated"]));
    expect(subset).toEqual(tier);
    expect(subset[0]!).toBe(tier[0]!);
    expect(subset[1]!).toBe(tier[1]!);
    expect(subset[2]!).toBe(tier[2]!);
  });

  test("loadedSubset returns the whole tier when every member is loaded", () => {
    const tier = [candidate("a"), candidate("b")];
    expect(loadedSubset(tier, new Set(["a", "b"]))).toEqual(tier);
  });
});

describe("local-loaded preference in decidePick (via pickTarget)", () => {
  const workspaceId = "ws-local";
  const model = "local-model";

  // Minimal in-memory Kv: MGET serves reads, and eval applies the optimistic
  // check/write script shape state.ts sends (checks fail the write when stale).
  function fakeKv(options: { failLoadedReads?: boolean } = {}) {
    const store = new Map<string, string>();
    const kv: Kv = {
      async get(key) {
        return store.get(key) ?? null;
      },
      async set(key, value) {
        store.set(key, value);
        return true;
      },
      async delete(...keys) {
        let removed = 0;
        for (const key of keys) if (store.delete(key)) removed++;
        return removed;
      },
      async increment(key) {
        const next = Number(store.get(key) ?? 0) + 1;
        store.set(key, String(next));
        return next;
      },
      async expire(key) {
        return store.has(key);
      },
      async eval(_script, keys, args) {
        const op = JSON.parse(args[0] ?? "{}") as {
          c: Array<[number, string | false]>;
          w: Array<[number, string | false, string]>;
        };
        for (const [index, expected] of op.c) {
          const key = keys[index - 1];
          if (!key || (store.get(key) ?? null) !== (expected === false ? null : expected)) {
            return 0;
          }
        }
        for (const [index, value] of op.w) {
          const key = keys[index - 1];
          if (!key) return 0;
          if (value === false) store.delete(key);
          else store.set(key, value);
        }
        return 1;
      },
      async command(name, args) {
        if (name !== "MGET") throw new Error(`unsupported command ${name}`);
        if (options.failLoadedReads && args.some((key) => key.includes(":local-loaded:"))) {
          throw new Error("loaded-marker read failed");
        }
        return args.map((key) => store.get(key) ?? null);
      },
    };
    return { kv, store };
  }

  function localPlan(
    slugs: string[],
    settings: Partial<RoutingSettings> = {},
    preferred?: RoutingPlan["preferred"],
  ): RoutingPlan {
    const providers: RoutingPlan["providers"] = slugs.map((slug) => ({
      workspaceId,
      slug,
      name: slug,
      npm: "@ai-sdk/openai-compatible",
      env: [],
      modelId: model,
      model: {
        model,
        context: 8192,
        max_output: 1024,
        pricing: { input: "0", output: "0" },
        supported_parameters: [],
        moderated: false,
      },
      pricing: { input: "0", output: "0" },
      routing: DEFAULT_PROVIDER_ROUTING,
      credentials: [{ id: `cred-${slug}`, priority: 0, weight: 1, secretName: `${slug}-key` }],
    }));
    return {
      workspaceId,
      ownerId: "owner-1",
      model,
      settings: { ...DEFAULT_ROUTING_SETTINGS, ...settings },
      providers,
      preferred: preferred ?? slugs.map((slug) => candidate(slug)),
    };
  }

  function seedLoaded(store: Map<string, string>, slug: string, loadedAt = Date.now()) {
    store.set(localAiLoadedKey(workspaceId, slug, model), JSON.stringify({ loadedAt }));
  }

  async function pickSlug(kv: Kv, plan: RoutingPlan, session?: RoutingSession) {
    const pick = await pickTarget(kv, plan, { session, excluded: new Set() });
    if (!pick.ok) throw new Error(pick.message);
    return pick.target.slug;
  }

  test("fresh loaded provider wins within an equal tier over strategy order", async () => {
    const { kv, store } = fakeKv();
    seedLoaded(store, "b");
    // Round-robin with an empty cursor would pick "a" first; loaded "b" wins instead.
    expect(await pickSlug(kv, localPlan(["a", "b"]))).toBe("b");
  });

  test("missing loaded markers leave strategy order untouched", async () => {
    const { kv } = fakeKv();
    expect(await pickSlug(kv, localPlan(["a", "b"]))).toBe("a");
  });

  test("stale loaded marker decays to neutral", async () => {
    const { kv, store } = fakeKv();
    seedLoaded(store, "b", Date.now() - LOCAL_AI_LOADED_FRESH_MS - 1000);
    expect(await pickSlug(kv, localPlan(["a", "b"]))).toBe("a");
  });

  test("unparsable loaded marker is cold", async () => {
    const { kv, store } = fakeKv();
    store.set(localAiLoadedKey(workspaceId, "b", model), "not-json");
    expect(await pickSlug(kv, localPlan(["a", "b"]))).toBe("a");
  });

  test("failed loaded-marker read is cold (advisory only)", async () => {
    const { kv, store } = fakeKv({ failLoadedReads: true });
    seedLoaded(store, "b");
    expect(await pickSlug(kv, localPlan(["a", "b"]))).toBe("a");
  });

  test("explicit pin to an unloaded provider is untouched by a loaded peer", async () => {
    const { kv, store } = fakeKv();
    seedLoaded(store, "b");
    const plan = localPlan(["a", "b"], {}, [candidate("a", 10)]);
    expect(await pickSlug(kv, plan)).toBe("a");
  });

  test("round-robin rotates among multiple loaded providers and skips cold ones", async () => {
    const { kv, store } = fakeKv();
    seedLoaded(store, "a");
    seedLoaded(store, "b");
    const plan = localPlan(["a", "b", "c"]);
    const picks: string[] = [];
    for (let index = 0; index < 3; index++) picks.push(await pickSlug(kv, plan));
    expect(picks).toEqual(["a", "b", "a"]);
  });

  test("fill-first prefers a loaded provider over the cold first provider", async () => {
    const { kv, store } = fakeKv();
    seedLoaded(store, "b");
    const plan = localPlan(["a", "b"], { strategy: "fill-first" });
    expect(await pickSlug(kv, plan)).toBe("b");
  });

  test("session affinity binding is not churned by a later loaded marker", async () => {
    const { kv, store } = fakeKv();
    const plan = localPlan(["a", "b"], { sessionAffinity: true });
    const session: RoutingSession = { primary: "chat:local-1", isSubagent: false };
    const first = await pickSlug(kv, plan, session);
    expect(first).toBe("a");
    seedLoaded(store, "b");
    expect(await pickSlug(kv, plan, session)).toBe("a");
  });

  // Sibling engine offers of the one Radium Local AI provider: same slug and dummy
  // credential, distinct candidate ids and per-offer loaded markers.
  const localSlug = "radium-local-ai";
  function localOfferPlan(settings: Partial<RoutingSettings> = {}): RoutingPlan {
    const credential = { id: "cred-local", priority: 0, weight: 1, secretName: "local-key" };
    const providers: RoutingPlan["providers"] = ["aaa", "bbb"].map((offerKey) => ({
      workspaceId,
      slug: localSlug,
      name: "Radium Local AI",
      npm: "radium-local-ai",
      env: ["API_KEY"],
      candidateId: `${localSlug}~${offerKey}`,
      offerKey,
      endpoint: `http://127.0.0.1/${offerKey}/v1`,
      modelId: `upstream-${offerKey}`,
      model: {
        model,
        upstream_model_id: `upstream-${offerKey}`,
        endpoint: `http://127.0.0.1/${offerKey}/v1`,
        context: 8192,
        max_output: 1024,
        pricing: { input: "0", output: "0" },
        supported_parameters: [],
        moderated: false,
      },
      pricing: { input: "0", output: "0" },
      routing: DEFAULT_PROVIDER_ROUTING,
      credentials: [credential],
    }));
    return {
      workspaceId,
      ownerId: "owner-1",
      model,
      settings: { ...DEFAULT_ROUTING_SETTINGS, ...settings },
      providers,
      preferred: ["aaa", "bbb"].map((offerKey) => ({
        provider: localSlug,
        id: `${localSlug}~${offerKey}`,
        offerKey,
        priority: 0,
        weight: 1,
      })),
    };
  }

  async function pickModelId(
    kv: Kv,
    plan: RoutingPlan,
    excluded: ReadonlySet<string> = new Set(),
    session?: RoutingSession,
  ) {
    const pick = await pickTarget(kv, plan, { session, excluded });
    if (!pick.ok) throw new Error(pick.message);
    return pick.target.modelId;
  }

  test("a loaded sibling offer wins the one provider's tier over its cold engine", async () => {
    const { kv, store } = fakeKv();
    store.set(
      localAiLoadedKey(workspaceId, localSlug, model, "bbb"),
      JSON.stringify({ loadedAt: Date.now() }),
    );
    const plan = localOfferPlan({ strategy: "fill-first" });
    expect(await pickModelId(kv, plan)).toBe("upstream-bbb");
  });

  test("excluding the failed sibling offer picks the other engine under the same credential", async () => {
    const { kv } = fakeKv();
    const plan = localOfferPlan();
    const excluded = new Set([targetKey(`${localSlug}~aaa`, "cred-local")]);
    expect(await pickModelId(kv, plan, excluded)).toBe("upstream-bbb");
  });

  test("session affinity binds the sibling offer, not just the shared slug", async () => {
    const { kv, store } = fakeKv();
    const plan = localOfferPlan({ sessionAffinity: true });
    const session: RoutingSession = { primary: "chat:local-sibling", isSubagent: false };
    expect(await pickModelId(kv, plan, new Set(), session)).toBe("upstream-aaa");
    store.set(
      localAiLoadedKey(workspaceId, localSlug, model, "bbb"),
      JSON.stringify({ loadedAt: Date.now() }),
    );
    expect(await pickModelId(kv, plan, new Set(), session)).toBe("upstream-aaa");
  });
});

describe("failure classification and cooldowns", () => {
  test("status classes map to CLIProxyAPI cooldowns", () => {
    const cooldownFor = (status: number) =>
      nextCooldown(null, decideFailure(failure(status), [], NOW), 0, NOW)?.nextRetryAt;

    expect(cooldownFor(401)).toBe(NOW + COOLDOWN.authMs);
    expect(cooldownFor(403)).toBe(NOW + COOLDOWN.authMs);
    expect(cooldownFor(404)).toBe(NOW + COOLDOWN.notFoundMs);
    expect(cooldownFor(503)).toBe(NOW + COOLDOWN.transientMs);
    expect(cooldownFor(418)).toBe(NOW + COOLDOWN.otherMs);
    expect(cooldownFor(400)).toBeUndefined();
    expect(decideFailure(failure(400), [], NOW).action).toBe("stop");
  });

  test("429 backoff escalates once per window and honors Retry-After with a floor", () => {
    const decision = decideFailure(failure(429), [], NOW);
    const first = nextCooldown(null, decision, 0, NOW)!;
    expect(first).toEqual({ nextRetryAt: NOW + 1000, backoffLevel: 1 });

    // A concurrent 429 inside the open window reuses it instead of escalating.
    expect(nextCooldown(first, decision, 0, NOW + 10)).toEqual(first);

    const afterExpiry = nextCooldown(first, decision, 0, NOW + 2000)!;
    expect(afterExpiry).toEqual({ nextRetryAt: NOW + 2000 + 2000, backoffLevel: 2 });

    const withRetryAfter = decideFailure(failure(429, "", { "retry-after": "2" }), [], NOW);
    expect(nextCooldown(null, withRetryAfter, 0, NOW)!.nextRetryAt).toBe(
      NOW + COOLDOWN.minQuotaCooldownMs,
    );
  });

  test("plan-limit bodies scope quota to the credential and bound the reset", () => {
    const body = JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: 600 } });
    const decision = decideFailure(failure(429, body), [], NOW);
    expect(decision.credentialScope).toBe(true);
    expect(decision.retryAfterMs).toBe(600_000);

    const billingBoundary = JSON.stringify({ error: { resets_in_seconds: 30 * 24 * 3600 } });
    expect(decideFailure(failure(429, billingBoundary), [], NOW).retryAfterMs).toBeUndefined();
  });

  test("later failures never shorten an active cooldown", () => {
    const longWindow = { nextRetryAt: NOW + COOLDOWN.authMs, backoffLevel: 0 };
    const transient = decideFailure(failure(503), [], NOW);
    expect(nextCooldown(longWindow, transient, 0, NOW)!.nextRetryAt).toBe(NOW + COOLDOWN.authMs);
  });

  test("transient cooldown setting: 0 uses 60s, -1 disables, n uses n seconds", () => {
    const transient = decideFailure(failure(502), [], NOW);
    expect(nextCooldown(null, transient, 0, NOW)!.nextRetryAt).toBe(NOW + 60_000);
    expect(nextCooldown(null, transient, -1, NOW)).toBeNull();
    expect(nextCooldown(null, transient, 5, NOW)!.nextRetryAt).toBe(NOW + 5_000);
  });

  test("owner error rules override the status class", () => {
    const rules = [
      {
        status: 400,
        match: ["context_length_exceeded"],
        matchRegex: [],
        action: "continue" as const,
      },
      {
        status: 503,
        match: [],
        matchRegex: ["^over.?loaded"],
        action: "stop-and-cooldown" as const,
      },
    ];

    const contextLength = decideFailure(failure(400, "context_length_exceeded"), rules, NOW);
    expect(contextLength).toMatchObject({ action: "continue", reason: undefined });

    const overloaded = decideFailure(failure(503, "overloaded"), rules, NOW);
    expect(overloaded).toMatchObject({ action: "stop", reason: "transient", forceCooldown: true });
    // Forced cooldown applies even when transient cooldowns are disabled.
    expect(nextCooldown(null, overloaded, -1, NOW)).not.toBeNull();
  });

  test("failures after output started are never retried", () => {
    const streamed = { ...failure(503), outputStarted: true };
    expect(decideFailure(streamed, [], NOW)).toMatchObject({ action: "stop", reason: "transient" });
  });
});

describe("routing sessions", () => {
  const request = (fields: Partial<ChatCompletions_RequestBody_Type>) =>
    ({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      ...fields,
    }) as ChatCompletions_RequestBody_Type;

  test("chat context, then client headers, then body identifiers win", async () => {
    const headers = new Headers({ "X-Session-ID": "client-session" });
    expect(
      (await extractRoutingSession(request({ prompt_cache_key: "pck" }), headers, "chat-1"))
        ?.primary,
    ).toBe("chat:chat-1");
    expect(
      (await extractRoutingSession(request({ prompt_cache_key: "pck" }), headers))?.primary,
    ).toBe("header:client-session");
    expect(
      (await extractRoutingSession(request({ session_id: "s", prompt_cache_key: "pck" })))?.primary,
    ).toBe("session:s");
    expect((await extractRoutingSession(request({ prompt_cache_key: "pck" })))?.primary).toBe(
      "pck:pck",
    );
  });

  test("a parent session header makes the request a subagent of the parent", async () => {
    const headers = new Headers({ "X-Session-ID": "child", "X-Parent-Session-ID": "parent" });
    expect(await extractRoutingSession(request({}), headers)).toEqual({
      primary: "header:child",
      fallback: "header:parent",
      isSubagent: true,
    });
  });

  test("only a client-sent session id is the client session", () => {
    const headers = new Headers({ "X-Session-ID": "ses_1" });
    expect(clientSessionId(request({ prompt_cache_key: "conv" }), headers)).toBe("ses_1");
    expect(clientSessionId(request({ prompt_cache_key: "conv" }))).toBe("conv");
    expect(clientSessionId(request({ user: "alice" }))).toBeUndefined();
    expect(clientSessionId(request({}))).toBeUndefined();
  });

  test("the first-turn message hash carries over once an assistant reply exists", async () => {
    const secret = "test-routing-session-secret-0123456789";
    const firstTurn = (await extractRoutingSession(
      request({
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
      }),
      undefined,
      undefined,
      { workspace: "workspace-a", secret },
    ))!;
    const secondTurn = (await extractRoutingSession(
      request({
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "more" },
        ],
      }),
      undefined,
      undefined,
      { workspace: "workspace-a", secret },
    ))!;
    expect(firstTurn.primary).toMatch(/^msg:[0-9a-f]{64}$/);
    expect(secondTurn.fallback).toBe(firstTurn.primary);
    expect(secondTurn.primary).not.toBe(firstTurn.primary);
    const sameInput = request({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
    });
    const other = await extractRoutingSession(sameInput, undefined, undefined, {
      workspace: "workspace-b",
      secret,
    });
    expect(other?.primary).not.toBe(firstTurn.primary);
    expect(await extractRoutingSession(sameInput)).toBeUndefined();
    expect((await extractRoutingSession(request({ prompt_cache_key: "explicit" })))?.primary).toBe(
      "pck:explicit",
    );
  });
});

describe("request provider preferences", () => {
  const candidates = [candidate("a", 10), candidate("b"), candidate("c")];

  test("a provider slug pins without fallbacks", () => {
    const preferences = routingPreferencesFromRequest("b");
    expect(applyRoutingPreferences(candidates, preferences, new Map())).toEqual([candidate("b")]);
  });

  test("order outranks owner priority; allow_fallbacks false drops unlisted providers", () => {
    const ordered = applyRoutingPreferences(
      candidates,
      routingPreferencesFromRequest({ order: ["c", "b"] }),
      new Map(),
    );
    expect(highestPriorityTier(ordered).map((entry) => entry.provider)).toEqual(["c"]);
    expect(ordered.map((entry) => entry.provider).sort()).toEqual(["a", "b", "c"]);

    const strict = applyRoutingPreferences(
      candidates,
      routingPreferencesFromRequest({ order: ["c"], allow_fallbacks: false }),
      new Map(),
    );
    expect(strict.map((entry) => entry.provider)).toEqual(["c"]);
  });

  test("sort ranks by metric and places unknown values last", () => {
    const metrics = new Map([
      ["a", { throughput: 10 }],
      ["b", { throughput: 80 }],
    ]);
    const sorted = applyRoutingPreferences(
      candidates,
      routingPreferencesFromRequest({ sort: { by: "throughput" }, ignore: [] }),
      metrics,
    );
    const byPriority = [...sorted].sort((left, right) => right.priority - left.priority);
    expect(byPriority.map((entry) => entry.provider)).toEqual(["b", "a", "c"]);
  });
});
