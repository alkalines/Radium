/**
 * Gateway hot-path micro-benchmark against the compose test services (`radium_test`, Valkey):
 * routing plan read, pick + report (Valkey Lua), and one completion's usage write.
 *
 *   bun scripts/bench-gateway.ts [iterations]
 */
import { DEFAULT_ROUTING_SETTINGS } from "contracts/routing/settings";

import { resolveRoutableProviders } from "../src/gateway/routable";
import {
  pickTarget,
  planRouting,
  reportAttempt,
  type RoutableTarget,
} from "../src/gateway/routing/state";
import { recordCompletion } from "../src/gateway/usage";
import { createTestContext, createTestUser, getTestServices } from "../src/test/auth";
import { appRouter } from "../src/trpc/router";

const iterations = Number(process.argv[2] ?? 2000);
const services = await getTestServices();
const { db, kv } = services.ports;

const user = await createTestUser();
const caller = appRouter.createCaller(await createTestContext(user.headers));
const { id: workspace } = await caller.workspaces.create();
const slug = `bench-${crypto.randomUUID()}`;
await caller.gateway.providers.import({
  workspace,
  provider: {
    slug: "p",
    name: "Bench",
    npm: "@ai-sdk/openai-compatible",
    env: ["API_KEY"],
    api: "http://127.0.0.1:9/v1",
  },
  models: [
    {
      global: {
        name: slug,
        slug,
        launch_date: Date.UTC(2026, 0, 1),
        type: "chat",
        description: "Bench",
        reasoning: false,
        features: {},
        architecture: { input_modalities: ["text"], output_modalities: ["text"], tokenizer: "GPT" },
        author: { name: "Bench", slug: "bench" },
      },
      provider: {
        model: slug,
        context: 128_000,
        max_output: 4096,
        pricing: { input: "0.000001", output: "0.000002" },
        supported_parameters: [],
        moderated: false,
      },
    },
  ],
});
for (let index = 0; index < 3; index++) {
  await caller.gateway.credentials.create({
    workspace,
    provider: "p",
    values: { API_KEY: `k-${index}` },
  });
}
await caller.gateway.routing.setSettings({
  workspace,
  settings: { ...DEFAULT_ROUTING_SETTINGS, strategy: "round-robin", sessionAffinity: true },
});

async function measure(name: string, run: (index: number) => Promise<unknown>) {
  for (let index = 0; index < 50; index++) await run(index);
  const samples: number[] = [];
  for (let index = 0; index < iterations; index++) {
    const start = performance.now();
    await run(index);
    samples.push(performance.now() - start);
  }
  samples.sort((left, right) => left - right);
  const at = (q: number) =>
    samples[Math.min(samples.length - 1, Math.floor(q * samples.length))]!.toFixed(3);
  console.log(`${name.padEnd(42)} p50 ${at(0.5)} ms  p95 ${at(0.95)} ms  p99 ${at(0.99)} ms`);
}

const request = { workspaceId: workspace, model: slug, preferences: { allowFallbacks: true } };
const plan = await planRouting(db, request);
const excluded = new Set<string>();
let target!: RoutableTarget;

await measure("resolveRoutableProviders (1 SQL)", () =>
  resolveRoutableProviders(db, workspace, slug),
);
await measure("planRouting (2 SQL in parallel)", () => planRouting(db, request));
await measure("pick, round-robin, no session", async () => {
  const pick = await pickTarget(kv, plan, { excluded });
  if (pick.ok) target = pick.target;
});
await measure("pick, session affinity (bound)", () =>
  pickTarget(kv, plan, { excluded, session: { primary: "bench-session", isSubagent: false } }),
);
await measure("report success (no cooldown)", () =>
  reportAttempt(kv, plan, { target, dispatchedAt: Date.now(), outcome: { type: "success" } }),
);
await measure("report 429 + success clearing it", async () => {
  const dispatchedAt = Date.now();
  await reportAttempt(kv, plan, {
    target,
    dispatchedAt,
    outcome: {
      type: "failure",
      reason: "quota",
      retryAfterMs: 1000,
      credentialScope: false,
      forceCooldown: false,
      rebindOnQuota: true,
      status: 429,
      message: "bench",
    },
  });
  await reportAttempt(kv, plan, {
    target,
    dispatchedAt: Date.now() + 1,
    outcome: { type: "success" },
  });
});
await measure("recordCompletion (1 statement)", () =>
  recordCompletion(db, {
    workspaceId: workspace,
    model: slug,
    target,
    stream: false,
    canceled: false,
    genId: `gen-${crypto.randomUUID()}`,
    providerGenId: "upstream",
    finishReason: "stop",
    generation: {
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        completion_tokens_details: {},
        prompt_tokens_details: {},
      },
      genTime: 500,
      ttft: 100,
    },
  }),
);

await caller.workspaces.archive({ workspace }).catch(() => undefined);
await services.ports.close();
