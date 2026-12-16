import { AvailabilityField } from "./model-manager-dialog";
import { test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelGroups } from "./model-groups";
import { catalogueView, modelChoices } from "./model-choices";
import {
  registrationDraft,
  providerDrafts,
  reviewedProvider,
  validDraft,
} from "./registration-draft";
import { ProviderStatus } from "./provider-credentials";
import { ListingResult } from "./model-sync";

const models = { a: { id: "unknown/a", name: "Example" } };
const catalogue = {
  one: { id: "one", name: "One", models },
  two: { id: "two", name: "Two", models },
};
test("one model row names both providers and uses the confirmed author without changing the original", () => {
  const choices = modelChoices(catalogue, []);
  expect(choices).toHaveLength(1);
  const choice = choices[0];
  expect(choice.providers.map((p) => p.name)).toEqual(["One", "Two"]);
  const author = { slug: "lab", name: "Corrected Lab" };
  expect(registrationDraft(choice.model, author)).toMatchObject({ slug: "lab/a", author });
  expect(choice.model.author.slug).toBe("unknown");
  expect(registrationDraft(undefined, author)).toBeUndefined();
});
test("provider status keeps credential management available when disconnected or disabled", () => {
  const render = (enabled: boolean, connected: boolean, pool: boolean[]) =>
    renderToStaticMarkup(
      <ProviderStatus
        enabled={enabled}
        connected={connected}
        credentials={pool.map((enabled) => ({ enabled }))}
        manage={() => {}}
      />,
    );
  expect(render(true, true, [true])).toContain("Available · 1 credential");
  expect(render(true, false, [])).toContain("Unavailable · 0 credentials");
  expect(render(true, true, [false])).toContain("Unavailable · 1 credential");
  const disabled = render(false, false, [true, false]);
  expect(disabled).toContain("Disabled · 2 credentials");
  expect(disabled).toContain('title="Manage credentials"');
  expect(disabled).toContain('aria-haspopup="dialog"');
  expect(disabled).toContain('type="button"');
});

test("provider model results keep failures and counts without routine sync captions", () => {
  const sync = {
    supported: true,
    connected: true,
    assigned: 3,
    suppressedIds: [],
    candidates: [{ upstreamId: "test" }],
    lastSyncedAt: 1234,
    nextSyncAt: 7890,
    lastError: { message: "Model listing failed.", at: 4567 },
  };
  const html = renderToStaticMarkup(<ListingResult sync={sync} />);
  expect(html).toContain("3 assigned · 1 candidate");
  expect(html).not.toContain("Last sync");
  expect(html).not.toContain("Next sync");
  expect(html).toContain("Model listing failed.");
  expect(renderToStaticMarkup(<ListingResult sync={{ ...sync, supported: false }} />)).toBe("");
});

test("assigned and registered models share one list with active prices and context", () => {
  const [candidate] = modelChoices(catalogue, []);
  const models = [
    { ...candidate.model, registered: true, name: "My model", slug: "lab/own" },
    { ...candidate.model, registered: false, name: "Assigned sample", slug: "lab/auto" },
  ];
  const offer = candidate.catalogue.get("one");
  if (!offer) throw new Error("Missing catalogue offer");
  const render = (search: string) =>
    renderToStaticMarkup(
      <ModelGroups
        models={models}
        providers={connections.map((c, i) => ({
          ...c,
          models: [
            {
              ...offer,
              model: "lab/auto",
              pricing: { input: "0.000005", output: "0.00003" },
              service_tiers: i
                ? undefined
                : [
                    { id: "priority", pricing: { input: "0.000008", output: "0.000012" } },
                    { id: "default", pricing: { input: "0.000004", output: "0.00002" } },
                  ],
              context: 128000,
            },
          ],
        }))}
        filtered={false}
        search={search}
        details={() => {}}
      />,
    );
  const html = render("");
  expect(html).toContain("My model");
  expect(html).toContain("Available Models");
  expect(html).toContain("Assigned sample");
  expect(html).toContain("In $4.00/M · Out $20.00/M · 128K context");
  expect(html).toContain("line-through");
  expect(html).not.toContain("Discovered models");
  expect(html).not.toContain("Assigned by providers");
  expect(render("Assigned sample")).not.toContain("My model");
});

test("provider filter puts unoffered registrations in a closed manual-add section", () => {
  const [choice] = modelChoices(catalogue, []);
  const html = renderToStaticMarkup(
    <ModelGroups
      models={[{ ...choice.model, registered: true }]}
      providers={[]}
      filtered
      search=""
      details={() => {}}
    />,
  );
  expect(html).toContain("Add a registered model");
  expect(html).not.toContain("Example");
  expect(html).not.toContain('role="switch"');
});

test("availability setting explains delisting and the manual alternative", () => {
  const field = (checked: boolean) =>
    renderToStaticMarkup(
      <AvailabilityField providerName="North" checked={checked} change={() => {}} />,
    );
  expect(field(true)).toContain("Sync model availability");
  expect(field(true)).toContain("Sync restores");
  expect(field(true)).toContain('aria-checked="true"');
  expect(field(false)).toContain('aria-checked="false"');
  expect(field(false)).toContain("even when North doesn’t list");
});

const connections = ["east", "west"].map((slug) => ({
  slug,
  id: slug,
  name: slug,
  npm: "@ai-sdk/openai-compatible" as const,
  env: [],
  createdAt: 0,
  enabled: true,
  models: [],
  sync: {
    supported: true,
    connected: true,
    assigned: 0,
    suppressedIds: [],
    lastError: null,
    candidates: [],
  },
}));
test("wizard merges native listings with catalogue defaults and preserves connection-specific IDs and prices", () => {
  const choices = modelChoices(
    {
      one: {
        id: "one",
        name: "One",
        models: { a: { id: "lab/a", name: "Preferred", cost: { input: 2, output: 0 } } },
      },
    },
    connections.map((c) => ({ ...c, catalogue_provider: "one" })),
    [
      {
        slug: "east",
        models: [
          {
            upstreamId: "lab/a",
            name: "Old name",
            pricing: { input: "0.1", output: "0.2" },
            context: 8192,
          },
        ],
      },
      {
        slug: "west",
        models: [
          { upstreamId: "alias", catalogueSlug: "lab/a" },
          { upstreamId: "other", name: "Native only", type: "image-generation" },
        ],
      },
    ],
  );
  expect(choices.map((c) => c.model.name)).toEqual(["Native only", "Preferred"]);
  expect(choices[0].model.type).toBe("image-generation");
  const [east, west] = providerDrafts(
    connections.map((c) => ({ ...c, catalogue_provider: "one" })),
    choices[1].model,
    choices[1],
  );
  expect(east).toMatchObject({
    enabled: true,
    upstreamId: "lab/a",
    input: "2",
    output: "0",
    offer: { context: 8192 },
  });
  expect(west.upstreamId).toBe("alias");
  expect(validDraft({ ...west, input: "-2" })).toBe(false);
  expect(reviewedProvider({ ...west, enabled: false })).toEqual({ slug: "west", enabled: false });
  expect(reviewedProvider({ ...east, input: "1.25" })).toMatchObject({
    offer: {
      pricing: { input: "0.00000125" },
      service_tiers: [{ pricing: { input: "0.00000125" } }],
    },
  });
});
test("bare IDs merge only for unambiguous catalogue entries and exclusions stay off", () => {
  const listing = [{ slug: "east", models: [{ upstreamId: "a" }] }];
  const [choice] = modelChoices(catalogue, connections, listing);
  expect(choice.native.get("east")?.upstreamId).toBe("a");
  const rows = providerDrafts(
    connections.map((c) => ({ ...c, disabled_models: [choice.model.slug] })),
    choice.model,
    choice,
  );
  expect(rows.every((r) => !r.enabled)).toBe(true);
  expect(
    modelChoices(
      {
        ...catalogue,
        three: { id: "three", name: "Three", models: { a: { id: "another/a", name: "Other" } } },
      },
      connections,
      listing,
    ),
  ).toHaveLength(3);
});

test("wizard filters model availability independently of unconfigured provider logos", () => {
  const providers = [
    {
      ...connections[0],
      catalogue_provider: "one",
      sync: { ...connections[0].sync, lastSyncedAt: 123 },
    },
  ];
  const choices = modelChoices(
    {
      ...catalogue,
      three: { id: "three", name: "Three", models: { b: { id: "lab/b", name: "Other" } } },
    },
    providers,
    [
      {
        slug: "east",
        models: [{ upstreamId: "unknown/a" }, { upstreamId: "new", name: "Native" }],
      },
    ],
  );
  const view = (models: boolean, logos: boolean) =>
    catalogueView(choices, providers, models, logos).map((c) => [
      c.model.name,
      c.providers.map((p) => p.name),
    ]);
  expect(view(false, false)).toEqual([
    ["Example", ["east"]],
    ["Native", ["east"]],
  ]);
  expect(view(false, true)).toEqual([
    ["Example", ["east", "Two"]],
    ["Native", ["east"]],
  ]);
  expect(view(true, false)).toContainEqual(["Other", []]);
  expect(view(true, true)).toContainEqual(["Other", ["Three"]]);
  expect(catalogueView(choices, [{ ...providers[0], enabled: false }], false, false)).toEqual([]);
  expect(
    catalogueView(
      choices,
      providers.map((p) => ({ ...p, disabled_models: ["unknown/a"] })),
      false,
      false,
    ).map((c) => c.model.name),
  ).toEqual(["Native"]);
});
