import { applyListing, catalogueMatcher, enrichListing } from "./model-matching";
import { expect, test } from "bun:test";
import type { ProviderSnapshot } from "contracts/gateway/provider";
import { discoverModels } from "./discovery";
const key = "secret-test-value";
const provider: ProviderSnapshot = {
  npm: "@ai-sdk/openai",
  slug: "lab",
  name: "Lab",
  env: ["KEY"],
  models: [],
};
test("Bearer adapters preserve the configured base; OpenRouter requests all modalities", async () => {
  for (const npm of [
    "@ai-sdk/openai",
    "@ai-sdk/openai-compatible",
    "@openrouter/ai-sdk-provider",
  ] as const) {
    const models = await discoverModels(
      { ...provider, npm, api: "https://test.invalid/v1/" },
      key,
      async (url, init) => {
        expect(url.pathname).toBe("/v1/models");
        expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${key}`);
        if (npm === "@openrouter/ai-sdk-provider")
          expect(url.searchParams.get("output_modalities")).toBe("all");
        return Response.json({
          data: [{ id: "test", architecture: { output_modalities: ["decisions"] } }],
        });
      },
    );
    expect(models).toMatchObject([{ upstreamId: "test", type: "decisions" }]);
  }
});
test("native pagination uses header credentials and follows the next cursor", async () => {
  for (const npm of ["@ai-sdk/google", "@ai-sdk/anthropic"] as const) {
    const google = npm === "@ai-sdk/google";
    const models = await discoverModels({ ...provider, npm }, key, async (url, init) => {
      expect(url.href).not.toContain(key);
      const headers = new Headers(init.headers);
      expect(headers.get(google ? "x-goog-api-key" : "x-api-key")).toBe(key);
      if (!google) expect(headers.get("anthropic-version")).toBe("2023-06-01");
      const last = url.searchParams.get(google ? "pageToken" : "after_id") === "a";
      if (google)
        return Response.json({
          models: [{ name: last ? "models/b" : "models/a" }],
          nextPageToken: last ? undefined : "a",
        });
      return Response.json({ data: [{ id: last ? "b" : "a" }], last_id: "a", has_more: !last });
    });
    expect(models).toMatchObject([{ upstreamId: "a" }, { upstreamId: "b" }]);
  }
});
test("rejects partial, looping and secret-bearing responses without forwarding details", async () => {
  for (const reply of [
    { data: [{ id: "x" }], has_more: true, last_id: "x" },
    { data: [{ id: key }], has_more: false },
    { data: [{}], has_more: false },
  ])
    await expect(
      discoverModels({ ...provider, npm: "@ai-sdk/anthropic" }, key, async () =>
        Response.json(reply),
      ),
    ).rejects.toThrow("Incomplete or invalid model listing.");
  await expect(
    discoverModels(provider, key, async () => {
      throw Error(key);
    }),
  ).rejects.toThrow("Incomplete or invalid model listing.");
  for (const npm of ["radium-local-ai", "@opencoredev/loginwithchatgpt-ai"] as const)
    expect(await discoverModels({ ...provider, npm }, key)).toBe("unsupported");
});

test("exact, crosswalk and unique same-author matches only", () => {
  const match = catalogueMatcher([
    { slug: "lab/a", author: "lab" },
    { slug: "lab/b", author: "lab" },
    { slug: "other/b", author: "other" },
  ]);
  expect(match({ upstreamId: "lab/a", catalogueSlug: "lab/b" }, "other")).toBe("lab/a");
  expect(match({ upstreamId: "b", catalogueSlug: "lab/b" }, "lab")).toBe("lab/b");
  expect(match({ upstreamId: "a" }, "lab")).toBe("lab/a");
  expect(match({ upstreamId: "b" }, "lab")).toBeUndefined();
  expect(match({ upstreamId: "a" }, "other")).toBeUndefined();
});
test("sync fills gaps, preserves owner prices, and respects removals and retired models", () => {
  const match = catalogueMatcher(["a", "b", "c"].map((slug) => ({ slug, author: "lab" })));
  const models = applyListing(
    provider,
    [
      { upstreamId: "a", pricing: { input: "0", output: "" }, context: 42 },
      { upstreamId: "b" },
      { upstreamId: "c" },
    ],
    ["c"],
    match,
  );
  expect(models).toHaveLength(2);
  const updated = applyListing(
    { ...provider, models },
    [
      {
        upstreamId: "a",
        pricing: { input: "1", output: "2" },
        context: 64,
        maxOutput: 5,
        lifecycle: "deprecated",
      },
      { upstreamId: "b", lifecycle: "retired" },
    ],
    [],
    match,
  );
  expect(updated).toMatchObject([
    { pricing: { input: "0", output: "2" }, context: 42, max_output: 5 },
    { availability: "unavailable" },
  ]);
  expect(
    applyListing({ ...provider, models: updated }, [{ upstreamId: "b" }], ["a"], match).map(
      (m) => m.availability,
    ),
  ).toEqual([undefined, undefined]);
});

test("models.dev fills bare fields only for the exact upstream model", async () => {
  const snapshot = { ...provider, catalogue_provider: "lab" };
  const listing = await enrichListing(
    snapshot,
    [{ upstreamId: "a", context: 128, pricing: { input: "0", output: "" } }, { upstreamId: "b" }],
    async () => ({
      lab: {
        id: "lab",
        name: "Lab",
        models: {
          a: {
            id: "a",
            name: "A",
            cost: { input: 1, output: 2 },
            limit: { context: 100, output: 32 },
          },
          b: { id: "other", name: "Wrong" },
        },
      },
    }),
  );
  expect(listing).toMatchObject([
    {
      upstreamId: "a",
      context: 128,
      maxOutput: 32,
      catalogueSlug: "lab/a",
      pricing: { input: "0", output: "0.000002" },
    },
    { upstreamId: "b" },
  ]);
  expect(listing[1]?.catalogueSlug).toBeUndefined();
});

test("OpenRouter follows offsets and rejects an incomplete final page", async () => {
  const router = { ...provider, npm: "@openrouter/ai-sdk-provider" as const };
  const first = Array.from({ length: 500 }, (_, i) => ({ id: `lab/${i}` }));
  const result = await discoverModels(router, key, async (url) =>
    Response.json({ data: url.searchParams.get("offset") === "500" ? [{ id: "last" }] : first }),
  );
  expect(result).toHaveLength(501);
  await expect(
    discoverModels(router, key, async () => Response.json({ data: [], total_count: 1 })),
  ).rejects.toThrow("Incomplete");
});

test("stored metadata and private official bases are refused before any fetch", async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    return Response.json({ data: [] });
  };
  await expect(
    discoverModels(
      { ...provider, npm: "@ai-sdk/openai-compatible", api: "http://169.254.169.254/v1" },
      key,
      request,
    ),
  ).rejects.toThrow("Incomplete or invalid model listing.");
  await expect(
    discoverModels({ ...provider, api: "http://192.168.1.5/v1" }, key, request),
  ).rejects.toThrow("Incomplete or invalid model listing.");
  expect(calls).toBe(0);
});

test("oversized listing pages are rejected", async () => {
  const data = Array.from({ length: 1001 }, (_, i) => ({ id: `m${i}` }));
  await expect(
    discoverModels({ ...provider, api: "https://test.invalid/v1" }, key, async () =>
      Response.json({ data }),
    ),
  ).rejects.toThrow("Incomplete or invalid model listing.");
});
