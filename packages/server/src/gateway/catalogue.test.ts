import { claimDueProviders, syncProviderModels } from "gateway/gateway/model-sync";
import { beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { and, eq } from "drizzle-orm";

import { secrets } from "platform/db/schema/secrets";
import {
  chatCompletions,
  models,
  workspaceProviders,
  providerModelSync,
} from "gateway/db/schema/gateway";
import { newId } from "platform/db/id";
import type { Database } from "platform/ports/types";
import { workspaceProviderSecretNamespace } from "platform/secrets/namespaces";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { appRouter } from "../trpc/router";
import { authenticateGatewayKey } from "gateway/keys";
import { resolveRoutableProviders } from "gateway/routable";

type Caller = ReturnType<typeof appRouter.createCaller>;
type User = { id: string; email: string; caller: Caller };

let db: Database;
let anonymous: Caller;

async function signedIn(): Promise<User> {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  return { id: created.id, email: created.email, caller: appRouter.createCaller(context) };
}

async function team() {
  const [owner, member, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  return { owner, member, stranger, workspace };
}

/** A model entry whose global slug is unique to this test run. */
function model(
  slug: string,
  input = "0.000001",
  type: "chat" | "embedding" | "decisions" = "chat",
): ImportModel {
  return {
    global: {
      name: slug,
      slug,
      launch_date: Date.UTC(2026, 0, 1),
      type,
      description: "Test model",
      reasoning: false,
      features: {},
      architecture: { input_modalities: ["text"], output_modalities: ["text"], tokenizer: "GPT" },
      author: { name: "Test Author", slug: "test-author" },
    },
    provider: {
      model: slug,
      context: 128_000,
      max_output: 4096,
      pricing: { input, output: "0.000002" },
      supported_parameters: ["tools"],
      moderated: false,
    },
  };
}

function provider(slug: string) {
  return {
    slug,
    name: `Provider ${slug}`,
    npm: "@ai-sdk/openai-compatible" as const,
    env: ["API_KEY"],
    api: "http://127.0.0.1:9/v1",
  };
}

beforeAll(async () => {
  db = (await getTestServices()).ports.db;
  anonymous = appRouter.createCaller(await createTestContext());
});

describe("providers", () => {
  test("owner-only configuration: member FORBIDDEN, stranger NOT_FOUND, anonymous UNAUTHORIZED", async () => {
    const { owner, member, stranger, workspace } = await team();
    const slug = `m-${crypto.randomUUID()}`;
    const input = { workspace, provider: provider("acme"), models: [model(slug)] };

    await expect(member.caller.gateway.providers.import(input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(stranger.caller.gateway.providers.import(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.gateway.providers.import(input)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await owner.caller.gateway.providers.import(input);

    const listed = await owner.caller.gateway.providers.list({ workspace });
    expect(listed).toMatchObject([{ slug: "acme", enabled: true, models: [{ model: slug }] }]);
    // Stored snapshots always carry a normalized default tier.
    expect(listed[0]!.models[0]!.service_tiers).toEqual([
      { id: "default", source: "base", pricing: { input: "0.000001", output: "0.000002" } },
    ]);
    await expect(member.caller.gateway.providers.list({ workspace })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(member.caller.gateway.credentials.list({ workspace })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(stranger.caller.gateway.models.available({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("global model rows are created once and never replaced by another workspace", async () => {
    const first = await team();
    const second = await team();
    const slug = `m-${crypto.randomUUID()}`;
    await first.owner.caller.gateway.providers.import({
      workspace: first.workspace,
      provider: provider("a"),
      models: [model(slug)],
    });
    const renamed = model(slug);
    renamed.global.name = "Hijacked";
    renamed.global.description = "Rewritten";
    await second.owner.caller.gateway.providers.import({
      workspace: second.workspace,
      provider: provider("b"),
      models: [renamed],
    });

    await first.owner.caller.gateway.credentials.create({
      workspace: first.workspace,
      provider: "a",
      values: { API_KEY: "sk-first-0001" },
    });
    const [available] = await first.member.caller.gateway.models.available({
      workspace: first.workspace,
    });
    expect(available).toMatchObject({
      slug,
      name: slug,
      description: "Test model",
      author: { slug: "test-author" },
    });
  });

  test("model edits: add, service tiers, remove", async () => {
    const { owner, workspace } = await team();
    const [one, two] = [`m-${crypto.randomUUID()}`, `m-${crypto.randomUUID()}`];
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("p"),
      models: [model(one)],
    });
    await owner.caller.gateway.providers.addModels({ workspace, slug: "p", models: [model(two)] });
    await owner.caller.gateway.providers.setModelServiceTiers({
      workspace,
      slug: "p",
      model: one,
      serviceTiers: [
        { id: "default", pricing: { input: "0.000003", output: "0.000004" } },
        { id: "flex", pricing: { input: "0.000001", output: "0.000001" } },
      ],
    });
    await owner.caller.gateway.providers.removeModel({ workspace, slug: "p", model: two });

    const [listed] = await owner.caller.gateway.providers.list({ workspace });
    expect(listed!.models.map((entry) => entry.model)).toEqual([one]);
    expect(listed!.models[0]).toMatchObject({
      pricing: { input: "0.000003", output: "0.000004" },
      service_tiers: [{ id: "default", source: "base" }, { id: "flex" }],
    });
    await expect(
      owner.caller.gateway.providers.setModelServiceTiers({
        workspace,
        slug: "p",
        model: two,
        serviceTiers: [],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("imported embedding models land as embedding type, stay routable, and leave chat listings", async () => {
    const { owner, workspace } = await team();
    const embedSlug = `emb-${crypto.randomUUID()}`;
    const chatSlug = `chat-${crypto.randomUUID()}`;
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("acme"),
      models: [model(embedSlug, "0.000001", "embedding"), model(chatSlug)],
    });

    const [embedRow] = await db
      .select({ type: models.type })
      .from(models)
      .where(eq(models.slug, embedSlug));
    expect(embedRow?.type).toBe("embedding");

    // The routable set itself is unchanged (one definition); chat listings filter by type.
    await owner.caller.gateway.credentials.create({
      workspace,
      provider: "acme",
      values: { API_KEY: "sk-test" },
    });
    const providers = await resolveRoutableProviders(db, workspace, embedSlug);
    expect(providers.map((entry) => entry.slug)).toEqual(["acme"]);

    const available = await owner.caller.gateway.models.available({ workspace });
    expect(available.map((entry) => entry.slug)).toContain(chatSlug);
    expect(available.map((entry) => entry.slug)).not.toContain(embedSlug);
  });

  test("OpenAI-compatible providers need a base URL", async () => {
    const { owner, workspace } = await team();
    const { api: _api, ...withoutApi } = provider("x");
    await expect(
      owner.caller.gateway.providers.import({ workspace, provider: withoutApi, models: [] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("credentials and routability", () => {
  test("values are write-only; routing sees enabled credentials of enabled providers only", async () => {
    const { owner, member, workspace } = await team();
    const slug = `m-${crypto.randomUUID()}`;
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("p"),
      models: [model(slug)],
    });

    await expect(resolveRoutableProviders(db, workspace, slug)).rejects.toThrow(
      "No BYOK credentials",
    );
    await expect(
      owner.caller.gateway.credentials.create({ workspace, provider: "p", values: {} }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      member.caller.gateway.credentials.create({
        workspace,
        provider: "p",
        values: { API_KEY: "x" },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const { id } = await owner.caller.gateway.credentials.create({
      workspace,
      provider: "p",
      label: "  Work  ",
      priority: 2,
      values: { API_KEY: "sk-secret-value-1234" },
    });
    const listed = await owner.caller.gateway.credentials.list({ workspace });
    expect(listed).toMatchObject([
      {
        id,
        name: "Work",
        label: "Work",
        preview: { API_KEY: "****1234" },
        enabled: true,
        priority: 2,
        weight: 1,
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain("sk-secret");

    const [routable] = await resolveRoutableProviders(db, workspace, slug);
    expect(routable).toMatchObject({
      slug: "p",
      modelId: slug,
      credentials: [{ id, priority: 2, weight: 1 }],
    });
    expect(await member.caller.gateway.models.available({ workspace })).toMatchObject([
      { slug, providers: [{ id: "p", model: slug }] },
    ]);

    await owner.caller.gateway.credentials.update({
      workspace,
      credential: id,
      enabled: false,
      label: "",
    });
    await expect(resolveRoutableProviders(db, workspace, slug)).rejects.toThrow(
      "No BYOK credentials",
    );
    expect(await member.caller.gateway.models.available({ workspace })).toEqual([]);
    expect(await owner.caller.gateway.credentials.list({ workspace })).toMatchObject([
      { label: null, name: "****1234", enabled: false },
    ]);

    await owner.caller.gateway.credentials.update({ workspace, credential: id, enabled: true });
    await owner.caller.gateway.providers.setEnabled({ workspace, slug: "p", enabled: false });
    await expect(resolveRoutableProviders(db, workspace, slug)).rejects.toThrow(
      "no configured providers",
    );
  });

  test("removing a provider tombstones it, deletes credentials and secrets, and stops routing", async () => {
    const { owner, member, workspace } = await team();
    const slug = `m-${crypto.randomUUID()}`;
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("p"),
      models: [model(slug)],
    });
    await owner.caller.gateway.credentials.create({
      workspace,
      provider: "p",
      values: { API_KEY: "k-1" },
    });
    const namespace = workspaceProviderSecretNamespace(workspace, "p");

    await owner.caller.gateway.providers.remove({ workspace, slug: "p" });

    const [row] = await db
      .select()
      .from(workspaceProviders)
      .where(and(eq(workspaceProviders.workspaceId, workspace), eq(workspaceProviders.slug, "p")));
    expect(row).toMatchObject({ enabled: false });
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(await db.select().from(secrets).where(eq(secrets.namespace, namespace))).toEqual([]);
    expect(await owner.caller.gateway.providers.list({ workspace })).toEqual([]);
    expect(await owner.caller.gateway.credentials.list({ workspace })).toEqual([]);
    expect(await member.caller.gateway.models.available({ workspace })).toEqual([]);
    await expect(resolveRoutableProviders(db, workspace, slug)).rejects.toThrow(
      "no configured providers",
    );
    await expect(
      owner.caller.gateway.credentials.create({
        workspace,
        provider: "p",
        values: { API_KEY: "k" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Importing again configures it afresh, without the removed credentials.
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("p"),
      models: [model(slug)],
    });
    expect(await owner.caller.gateway.providers.list({ workspace })).toMatchObject([
      { slug: "p", enabled: true },
    ]);
    expect(await owner.caller.gateway.credentials.list({ workspace })).toEqual([]);
  });
});

describe("default and title models", () => {
  test("only routable models are accepted, and a default that stops being routable reads as unset", async () => {
    const { owner, member, workspace } = await team();
    const slug = `m-${crypto.randomUUID()}`;
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("p"),
      models: [model(slug)],
    });

    await expect(
      owner.caller.gateway.models.setDefaultModel({ workspace, model: slug }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await owner.caller.gateway.credentials.create({
      workspace,
      provider: "p",
      values: { API_KEY: "k-1" },
    });
    await expect(
      member.caller.gateway.models.setDefaultModel({ workspace, model: slug }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await owner.caller.gateway.models.setDefaultModel({ workspace, model: slug });
    await owner.caller.gateway.models.setTitleModel({ workspace, model: slug });
    await expect(
      member.caller.gateway.models.setOpenUiRepairModel({ workspace, model: slug }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await owner.caller.gateway.models.setOpenUiRepairModel({ workspace, model: slug });
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      defaultModel: slug,
      titleModel: slug,
      openUiRepairModel: slug,
    });

    await owner.caller.gateway.providers.setEnabled({ workspace, slug: "p", enabled: false });
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      defaultModel: null,
      titleModel: null,
      openUiRepairModel: null,
    });
    await owner.caller.gateway.providers.setEnabled({ workspace, slug: "p", enabled: true });
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      defaultModel: slug,
    });

    await owner.caller.gateway.models.setDefaultModel({ workspace, model: null });
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      defaultModel: null,
    });
  });

  test("decisions title model accepts only routable decisions models and reads as unset when unroutable", async () => {
    const { owner, member, workspace } = await team();
    const decisionsSlug = `d-${crypto.randomUUID()}`;
    const chatSlug = `m-${crypto.randomUUID()}`;
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("p"),
      models: [model(decisionsSlug, "0.000001", "decisions"), model(chatSlug)],
    });
    await owner.caller.gateway.credentials.create({
      workspace,
      provider: "p",
      values: { API_KEY: "k-1" },
    });

    // A chat model cannot be the decisions title model; a decisions model cannot be the title model.
    await expect(
      owner.caller.gateway.models.setTitleDecisionsModel({ workspace, model: chatSlug }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      owner.caller.gateway.models.setTitleModel({ workspace, model: decisionsSlug }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      member.caller.gateway.models.setTitleDecisionsModel({
        workspace,
        model: decisionsSlug,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await owner.caller.gateway.models.setTitleDecisionsModel({
      workspace,
      model: decisionsSlug,
    });
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      titleDecisionsModel: decisionsSlug,
    });
    // The decisions listing carries it; the chat listing does not.
    expect(
      (await member.caller.gateway.models.availableDecisions({ workspace })).map(
        (entry) => entry.slug,
      ),
    ).toContain(decisionsSlug);
    expect(
      (await member.caller.gateway.models.available({ workspace })).map((entry) => entry.slug),
    ).not.toContain(decisionsSlug);

    await owner.caller.gateway.providers.setEnabled({ workspace, slug: "p", enabled: false });
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      titleDecisionsModel: null,
    });
    await owner.caller.gateway.providers.setEnabled({ workspace, slug: "p", enabled: true });

    await owner.caller.gateway.models.setTitleDecisionsModel({ workspace, model: null });
    expect(await member.caller.workspaces.settings({ workspace })).toMatchObject({
      titleDecisionsModel: null,
    });
  });
});

describe("API keys", () => {
  test("owner creates, lists, renames and revokes; revocation takes effect on the next call", async () => {
    const { owner, member, stranger, workspace } = await team();
    await expect(member.caller.gateway.keys.create({ workspace, name: "k" })).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
      },
    );
    await expect(stranger.caller.gateway.keys.list({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.gateway.keys.list({ workspace })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    const created = await owner.caller.gateway.keys.create({ workspace, name: " CI " });
    expect(created.key).toStartWith("rad-sk-");
    expect(created.preview).toBe(`rad-sk-…${created.key.slice(-4)}`);
    expect(await owner.caller.gateway.keys.list({ workspace })).toMatchObject([
      {
        id: created.id,
        name: "CI",
        preview: created.preview,
        telemetry: "workspace",
        workerId: null,
      },
    ]);
    expect(JSON.stringify(await owner.caller.gateway.keys.list({ workspace }))).not.toContain(
      created.key,
    );

    const authenticated = await authenticateGatewayKey(db, created.key);
    expect(authenticated).toMatchObject({
      ok: true,
      identity: { apiKeyId: created.id, workspaceId: workspace, ownerId: owner.id },
    });
    expect(await authenticateGatewayKey(db, `${created.key}x`)).toEqual({
      ok: false,
      reason: "invalid",
    });

    await owner.caller.gateway.keys.rename({ workspace, key: created.id, name: "Deploy" });
    await owner.caller.gateway.keys.setTelemetry({ workspace, key: created.id, telemetry: "off" });
    expect(await owner.caller.gateway.keys.list({ workspace })).toMatchObject([
      { name: "Deploy", telemetry: "off" },
    ]);

    await owner.caller.gateway.keys.revoke({ workspace, key: created.id });
    expect(await authenticateGatewayKey(db, created.key)).toEqual({ ok: false, reason: "invalid" });
    expect(await owner.caller.gateway.keys.list({ workspace })).toEqual([]);
    await expect(
      owner.caller.gateway.keys.rename({ workspace, key: created.id, name: "x" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("keys of an archived workspace stop authenticating; keys are scoped to their workspace", async () => {
    const { owner, workspace } = await team();
    const other = await team();
    await owner.caller.workspaces.create();
    const created = await owner.caller.gateway.keys.create({ workspace, name: "k" });

    await expect(
      other.owner.caller.gateway.keys.revoke({ workspace: other.workspace, key: created.id }),
    ).resolves.toBeUndefined();
    expect((await authenticateGatewayKey(db, created.key)).ok).toBe(true);

    await owner.caller.workspaces.archive({ workspace });
    expect(await authenticateGatewayKey(db, created.key)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("completion kind", () => {
  test("kind defaults to completion, accepts embedding, and rejects unknown kinds", async () => {
    const { owner, workspace } = await team();
    const slug = `m-${crypto.randomUUID()}`;
    await owner.caller.gateway.providers.import({
      workspace,
      provider: provider("acme"),
      models: [model(slug)],
    });
    const [row] = await db.select({ id: models.id }).from(models).where(eq(models.slug, slug));
    const base = {
      workspaceId: workspace,
      provider: "acme",
      modelId: row!.id,
      streamed: false,
      canceled: false,
      genId: `gen-${crypto.randomUUID()}`,
      providerGenId: "",
      promptTokens: 3,
      completionTokens: 0,
      ttftMs: 0,
      genTimeMs: 0,
      finishReason: "stop",
    };

    await db.insert(chatCompletions).values({ id: newId(), ...base });
    await db.insert(chatCompletions).values({ id: newId(), ...base, kind: "embedding" });
    let rejected = false;
    try {
      await db.insert(chatCompletions).values({ id: newId(), ...base, kind: "bogus" as never });
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);

    const kinds = await db
      .select({ kind: chatCompletions.kind })
      .from(chatCompletions)
      .where(eq(chatCompletions.workspaceId, workspace))
      .orderBy(chatCompletions.createdAt);
    expect(kinds.map(({ kind }) => kind)).toEqual(["completion", "embedding"]);
  });
});

test("owner registration, native assignment and durable suppression share one routable set", async () => {
  const { owner, member, workspace } = await team();
  const gateway = owner.caller.gateway;
  const slug = `lab/${crypto.randomUUID()}`,
    candidate = crypto.randomUUID();
  const entry = model(slug);
  const input = { workspace, slug: "native" };
  await expect(
    member.caller.gateway.models.register({ workspace, model: entry.global }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(member.caller.gateway.providers.syncModels(input)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await gateway.models.register({ workspace, model: entry.global });
  await gateway.models.register({ workspace, model: { ...entry.global, name: "replacement" } });
  expect(await gateway.models.registered({ workspace })).toMatchObject([
    { name: slug, registered: true },
  ]);
  expect(await gateway.models.available({ workspace })).toEqual([]);
  let data = [{ id: slug }, { id: candidate }];
  let status = 200;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== "Bearer test-listing-key")
        return new Response(null, { status: 401 });
      return Response.json({ data }, { status });
    },
  });
  try {
    await gateway.providers.import({
      workspace,
      provider: { ...provider("native"), api: `http://127.0.0.1:${server.port}/v1` },
      models: [],
    });
    expect(await gateway.providers.syncModels(input)).toBe("disconnected");
    await gateway.credentials.create({
      workspace,
      provider: "native",
      values: { API_KEY: "test-listing-key" },
    });
    expect(await gateway.providers.syncModels(input)).toBe("queued");
    expect(await gateway.providers.syncModels(input)).toBe("pending");
    const deps = (await getTestServices()).gateway.deps;
    await syncProviderModels(deps, workspace, "native");
    expect(await gateway.providers.list({ workspace })).toMatchObject([
      { sync: { assigned: 1, candidates: [{ upstreamId: candidate }] } },
    ]);
    expect(await gateway.models.available({ workspace })).toMatchObject([{ slug }]);
    data = [];
    status = 503;
    await syncProviderModels(deps, workspace, "native");
    expect(await gateway.providers.list({ workspace })).toMatchObject([
      { sync: { lastError: { status: 503 } } },
    ]);
    const visible = await member.caller.gateway.models.available({ workspace });
    expect(visible).toHaveLength(1);
    expect(JSON.stringify(visible)).not.toContain("Model listing failed");
    status = 200;
    await syncProviderModels(deps, workspace, "native");
    expect(await gateway.models.available({ workspace })).toEqual([]);
    await expect(resolveRoutableProviders(db, workspace, slug)).rejects.toThrow(
      "no configured providers",
    );
    await expect(gateway.models.setDefaultModel({ workspace, model: slug })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    data = [{ id: slug }];
    await syncProviderModels(deps, workspace, "native");
    expect(await gateway.models.available({ workspace })).toHaveLength(1);
    await gateway.providers.removeModel({ ...input, model: slug });
    await syncProviderModels(deps, workspace, "native");
    expect(await gateway.models.available({ workspace })).toEqual([]);
    await gateway.providers.addModels({ ...input, models: [entry] });
    expect(await gateway.providers.list({ workspace })).toMatchObject([
      { sync: { suppressedIds: [] } },
    ]);
    await gateway.providers.addModels({ ...input, models: [entry], autoManaged: false });
    expect(await gateway.providers.list({ workspace })).toMatchObject([
      { sync: { suppressedIds: [slug] } },
    ]);
    data = [];
    await syncProviderModels(deps, workspace, "native");
    expect(await gateway.models.available({ workspace })).toHaveLength(1);
    await gateway.providers.setModelAutoManaged({ ...input, upstreamId: slug, autoManaged: true });
    const other = `lab/${crypto.randomUUID()}`;
    const elsewhere = await owner.caller.workspaces.create();
    await gateway.models.register({ workspace: elsewhere.id, model: model(other).global });
    data = [{ id: other }];
    await syncProviderModels(deps, workspace, "native");
    expect(await gateway.models.available({ workspace })).toMatchObject([{ slug: other }]);
    expect(await gateway.models.registered({ workspace })).toContainEqual(
      expect.objectContaining({ slug: other, registered: false }),
    );
    await db
      .update(providerModelSync)
      .set({ nextSyncAt: new Date(0) })
      .where(eq(providerModelSync.workspaceId, workspace));
    const now = new Date();
    expect(await claimDueProviders(db, now)).toContainEqual({
      workspaceId: workspace,
      slug: "native",
    });
    expect(await claimDueProviders(db, now)).not.toContainEqual({
      workspaceId: workspace,
      slug: "native",
    });
  } finally {
    server.stop(true);
  }
});

test("reviewed registration is atomic and per-model access survives provider disablement and sync", async () => {
  const { owner, member, workspace } = await team();
  const api = owner.caller.gateway;
  const first = model(`lab/${crypto.randomUUID()}`),
    second = model(`lab/${crypto.randomUUID()}`);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ data: [{ id: first.global.slug }, { id: second.global.slug }] }),
  });
  try {
    for (const slug of ["a", "b"]) {
      await api.providers.import({
        workspace,
        provider: { ...provider(slug), api: `http://127.0.0.1:${server.port}/v1` },
        models: [],
      });
      await api.credentials.create({
        workspace,
        provider: slug,
        values: { API_KEY: "key-for-test" },
      });
    }
    const selection = {
      workspace,
      model: first.global,
      providers: [
        { slug: "a", enabled: true, offer: first.provider },
        { slug: "b", enabled: false },
      ],
    };
    await expect(
      api.models.register({
        ...selection,
        providers: [...selection.providers, { slug: "gone", enabled: false }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await api.models.registered({ workspace })).toEqual([]);
    expect((await api.providers.list({ workspace })).map((p) => p.models)).toEqual([[], []]);
    await api.models.register(selection);
    await api.models.register({
      workspace,
      model: second.global,
      providers: [
        { slug: "a", enabled: true, offer: second.provider },
        { slug: "b", enabled: true, offer: second.provider },
      ],
    });
    const route = { workspace, slug: "a", model: second.global.slug };
    await expect(
      member.caller.gateway.providers.setModelEnabled({ ...route, enabled: false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.caller.gateway.models.listings({ workspace })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await api.providers.setModelEnabled({ ...route, enabled: false });
    const deps = (await getTestServices()).gateway.deps;
    for (const slug of ["a", "b"]) await syncProviderModels(deps, workspace, slug);
    expect(
      (await api.providers.list({ workspace })).find((p) => p.slug === "b")?.models,
    ).toHaveLength(1);
    expect(
      (await resolveRoutableProviders(db, workspace, second.global.slug)).map((p) => p.slug),
    ).toEqual(["b"]);
    expect(
      (await resolveRoutableProviders(db, workspace, first.global.slug)).map((p) => p.slug),
    ).toEqual(["a"]);
    await api.providers.setEnabled({ workspace, slug: "b", enabled: false });
    expect(await api.providers.syncModels({ workspace, slug: "b" })).toBe("disabled");
    expect((await api.models.available({ workspace })).map((m) => m.slug)).toEqual([
      first.global.slug,
    ]);
    await expect(
      api.models.setDefaultModel({ workspace, model: second.global.slug }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await api.providers.setEnabled({ workspace, slug: "b", enabled: true });
    await api.providers.setModelEnabled({ ...route, enabled: true });
    expect(await resolveRoutableProviders(db, workspace, second.global.slug)).toHaveLength(2);
    expect(await resolveRoutableProviders(db, workspace, first.global.slug)).toHaveLength(1);
  } finally {
    server.stop(true);
  }
});
