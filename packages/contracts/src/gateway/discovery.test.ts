import { expect, test } from "bun:test";
import { discoveredModelSchema } from "./discovery";
import { providerSnapshotSchema, normalizeProviderSnapshot } from "./provider";

test("bare and enriched adapter records need only the native id", () => {
  for (const record of [
    { upstreamId: "gpt" },
    { upstreamId: "custom", name: "Custom" },
    { upstreamId: "lab/a", pricing: { input: "0", output: "1" }, outputs: ["text"] },
    { upstreamId: "claude", lifecycle: "active" },
    { upstreamId: "gemini", context: 1000, maxOutput: 42 },
  ])
    expect(discoveredModelSchema.parse(record)).toEqual(record);
  expect(discoveredModelSchema.safeParse({ name: "missing" }).success).toBe(false);
});
test("legacy snapshots normalize tiers without introducing availability", () => {
  const pricing = { input: "", output: "" };
  const offer = {
    model: "lab/a",
    context: 0,
    max_output: 0,
    pricing,
    supported_parameters: [],
    moderated: false,
  };
  const snapshot = {
    slug: "test",
    name: "Test",
    npm: "@ai-sdk/openai" as const,
    env: [],
    models: [offer],
  };
  expect(normalizeProviderSnapshot(providerSnapshotSchema.parse(snapshot))).toStrictEqual({
    ...snapshot,
    models: [{ ...offer, service_tiers: [{ id: "default", source: "base", pricing }] }],
  });
});
