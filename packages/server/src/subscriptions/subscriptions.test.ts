import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { encryptJson, sign, type StoredSession } from "@opencoredev/loginwithchatgpt-server";
import { OPENAI_CODEX_SLUG } from "contracts/gateway/provider";
import { eq } from "drizzle-orm";

import { credentialLimits, workspaceCredentials } from "gateway/db/schema/gateway";
import { readCredentialValues } from "gateway/credentials";
import { createApp } from "../http/app";
import { createGateway, gatewayConfig } from "gateway";
import { CHATGPT_USAGE_URL, chatGPTLimitAdapter } from "gateway/limits/adapters/chatgpt";
import type { Database } from "platform/ports/types";
import { subscriptionSecretNamespace } from "platform/secrets/namespaces";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { uniqueKey } from "../test/services";
import { appRouter } from "../trpc/router";
import { bindOAuthCredential, unbindOAuthCredential } from "gateway/subscriptions/bind";
import {
  CHATGPT_SUBSCRIPTION_NPM,
  CHATGPT_SUBSCRIPTION_PATH,
  createChatGPTSubscriptionFetch,
  getChatGPTTokens,
  type ChatGPTSubscriptionDeps,
} from "gateway/subscriptions/chatgpt";
import {
  CHATGPT_SESSION_COOKIE,
  chatGPTSessionId,
  createRateLimitStore,
  createSessionStore,
  pruneExpiredSessions,
} from "gateway/subscriptions/chatgpt-session";
import { subscriptionAdapter } from "gateway/subscriptions/registry";

type Services = Awaited<ReturnType<typeof getTestServices>>;

const LWC_SECRET = "test-lwc-secret-0123456789abcdef";
const NAMESPACE = subscriptionSecretNamespace(OPENAI_CODEX_SLUG);

let services: Services;
let db: Database;
let deps: ChatGPTSubscriptionDeps;

const realFetch = globalThis.fetch;

/** Poll deps over the test services, with the test subscription secret in gateway config. */
function pollDeps() {
  return {
    db,
    kv: services.ports.kv,
    secrets: services.secrets,
    config: { ...gatewayConfig(services.env), subscriptionSecret: LWC_SECRET },
  };
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

beforeAll(async () => {
  services = await getTestServices();
  db = services.ports.db;
  deps = {
    db,
    kv: services.ports.kv,
    secrets: services.secrets,
    subscriptionSecret: LWC_SECRET,
    siteUrl: services.env.SITE_URL,
  };
});

async function signedIn() {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  return {
    id: created.id,
    email: created.email,
    headers: created.headers,
    caller: appRouter.createCaller(context),
  };
}

/** A workspace (owner, member, stranger) with the ChatGPT subscription provider configured. */
async function setup() {
  const [owner, member, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  const slug = `m-${crypto.randomUUID()}`;
  await owner.caller.gateway.providers.import({
    workspace,
    provider: {
      slug: OPENAI_CODEX_SLUG,
      name: "ChatGPT",
      npm: CHATGPT_SUBSCRIPTION_NPM,
      env: [],
      credential_type: "oauth",
      oauth_flow: "chatgpt-device",
    },
    models: [
      {
        global: {
          name: slug,
          slug,
          launch_date: Date.UTC(2026, 0, 1),
          type: "chat",
          description: "Test model",
          reasoning: false,
          features: {},
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["text"],
            tokenizer: "GPT",
          },
          author: { name: "Test Author", slug: "test-author" },
        },
        provider: {
          model: slug,
          context: 128_000,
          max_output: 4096,
          pricing: { input: "0.000001", output: "0.000002" },
          supported_parameters: ["tools"],
          moderated: false,
        },
      },
    ],
  });
  return { owner, member, stranger, workspace };
}

/** A signed session cookie (`name=value`) as a browser would store it. */
async function sessionCookie(sessionId: string) {
  return `${CHATGPT_SESSION_COOKIE}=${encodeURIComponent(await sign(sessionId, LWC_SECRET))}`;
}

/** Stores an authenticated ChatGPT session the way the library would after a device login. */
async function seedSession(options: {
  account: string;
  email?: string;
  plan?: string;
  expiresInMs?: number;
}) {
  const sessionId = crypto.randomUUID();
  const now = Date.now();
  const stored: StoredSession = {
    status: "authenticated",
    tokensCipher: await encryptJson(
      { accessToken: `access-${sessionId}`, accountId: options.account, expiresAt: now + 3600_000 },
      LWC_SECRET,
    ),
    user: { accountId: options.account, email: options.email, plan: options.plan },
    createdAt: now,
    updatedAt: now,
  };
  await createSessionStore(deps).set(sessionId, stored, { ttlMs: options.expiresInMs ?? 3600_000 });
  return { sessionId, cookie: await sessionCookie(sessionId) };
}

async function sessionSecret(sessionId: string) {
  return await services.secrets.get(db, { namespace: NAMESPACE, name: sessionId });
}

async function credentialsOf(workspace: string) {
  return await db
    .select()
    .from(workspaceCredentials)
    .where(eq(workspaceCredentials.workspaceId, workspace));
}

describe("session store", () => {
  test("round-trips a session as a Secret Store secret with an expiry", async () => {
    const store = createSessionStore(deps);
    const id = crypto.randomUUID();
    const session: StoredSession = {
      status: "pending",
      createdAt: 1,
      updatedAt: 2,
      tokensCipher: "iv.data",
    };

    await store.set(id, session, { ttlMs: 60_000 });

    expect(await store.get(id)).toEqual(session);
    const stored = await sessionSecret(id);
    expect(stored).toMatchObject({
      ok: true,
      metadata: { kind: "subscription", provider: OPENAI_CODEX_SLUG },
    });
    expect(stored.ok && stored.metadata?.expiresAt).toBeGreaterThan(Date.now() + 50_000);

    await store.delete(id);
    expect(await store.get(id)).toBeUndefined();
    await store.delete(id);
  });

  test("an expired session reads as absent and the prune task deletes only expired ones", async () => {
    const store = createSessionStore(deps);
    const expired = crypto.randomUUID();
    const live = crypto.randomUUID();
    const session: StoredSession = { status: "pending", createdAt: 1, updatedAt: 2 };
    await store.set(expired, session, { ttlMs: -1000 });
    await store.set(live, session, { ttlMs: 60_000 });

    expect(await store.get(expired)).toBeUndefined();
    expect(await store.get(live)).toEqual(session);

    expect(await pruneExpiredSessions(db)).toBeGreaterThanOrEqual(1);
    expect((await sessionSecret(expired)).ok).toBe(false);
    expect((await sessionSecret(live)).ok).toBe(true);
  });

  test("rate-limit buckets live in Valkey and expire with their window", async () => {
    const store = createRateLimitStore(services.ports.kv);
    const key = uniqueKey("bucket");
    await store.set(key, { count: 3, resetAt: 99 }, { ttlMs: 80 });
    expect(await store.get(key)).toEqual({ count: 3, resetAt: 99 });

    // Valkey expires the key on its own clock; fake timers cannot advance it.
    await Bun.sleep(150);
    expect(await store.get(key)).toBeUndefined();

    await store.set(key, { count: 1, resetAt: 1 });
    await store.delete(key);
    expect(await store.get(key)).toBeUndefined();
  });

  test("the session ID is read from a signed cookie; other shapes yield nothing", async () => {
    expect(chatGPTSessionId(await sessionCookie("abc"))).toBe("abc");
    expect(chatGPTSessionId("other=abc.sig")).toBeUndefined();
    expect(chatGPTSessionId(`${CHATGPT_SESSION_COOKIE}=nosignature`)).toBeUndefined();
  });
});

describe("binding", () => {
  const bind = (workspace: string, session: { cookie: string }, account: string, plan?: string) =>
    bindOAuthCredential(deps, {
      workspaceId: workspace,
      provider: OPENAI_CODEX_SLUG,
      account,
      credentials: { sessionCookie: session.cookie },
      preview: { account: `${account}@example.test` },
      plan,
    });

  test("a login adds a credential with its secret, limit row and plan; the same session again changes nothing", async () => {
    const { workspace } = await setup();
    const session = await seedSession({ account: "alice" });

    expect(await bind(workspace, session, "alice", "plus")).toBe(true);
    expect(await bind(workspace, session, "alice", "plus")).toBe(false);

    const [credential, ...rest] = await credentialsOf(workspace);
    expect(rest).toEqual([]);
    expect(credential).toMatchObject({
      account: "alice",
      preview: { account: "alice@example.test" },
    });
    expect(await readCredentialValues(deps, credential!)).toEqual({
      sessionCookie: session.cookie,
    });
    const [limits] = await db
      .select()
      .from(credentialLimits)
      .where(eq(credentialLimits.credentialId, credential!.id));
    expect(limits).toMatchObject({ plan: "plus" });
    expect(limits!.nextPollAt).not.toBeNull();
  });

  test("reconnecting an account replaces its values and ends the old session; other accounts add", async () => {
    const { workspace } = await setup();
    const first = await seedSession({ account: "alice" });
    const second = await seedSession({ account: "alice" });
    const bob = await seedSession({ account: "bob" });

    await bind(workspace, first, "alice");
    await bind(workspace, bob, "bob");
    await bind(workspace, second, "alice");

    const rows = await credentialsOf(workspace);
    expect(rows.map((row) => row.account).sort()).toEqual(["alice", "bob"]);
    const alice = rows.find((row) => row.account === "alice")!;
    expect(await readCredentialValues(deps, alice)).toEqual({ sessionCookie: second.cookie });
    expect((await sessionSecret(first.sessionId)).ok).toBe(false);
    expect((await sessionSecret(second.sessionId)).ok).toBe(true);
    expect((await sessionSecret(bob.sessionId)).ok).toBe(true);
  });

  test("unbinding removes only the credential holding that session, with its secret", async () => {
    const { workspace } = await setup();
    const alice = await seedSession({ account: "alice" });
    const bob = await seedSession({ account: "bob" });
    await bind(workspace, alice, "alice");
    await bind(workspace, bob, "bob");

    const args = { workspaceId: workspace, provider: OPENAI_CODEX_SLUG };
    expect(
      await unbindOAuthCredential(deps, { ...args, credentials: { sessionCookie: alice.cookie } }),
    ).toBe(true);
    expect(
      await unbindOAuthCredential(deps, { ...args, credentials: { sessionCookie: alice.cookie } }),
    ).toBe(false);

    const rows = await credentialsOf(workspace);
    expect(rows.map((row) => row.account)).toEqual(["bob"]);
    const removedSecret = await services.secrets.get(db, {
      namespace: `workspace:${workspace}:provider:${OPENAI_CODEX_SLUG}`,
      name: bob.sessionId,
    });
    expect(removedSecret.ok).toBe(false);
  });

  test("removing a credential through the pool ends its upstream session", async () => {
    const { owner, workspace } = await setup();
    const session = await seedSession({ account: "alice" });
    await bind(workspace, session, "alice");
    const [credential] = await credentialsOf(workspace);

    await owner.caller.gateway.credentials.remove({ workspace, credential: credential!.id });

    expect(await credentialsOf(workspace)).toEqual([]);
    expect((await sessionSecret(session.sessionId)).ok).toBe(false);
  });

  test("only configured OAuth providers can be bound", async () => {
    const { workspace } = await setup();
    const session = await seedSession({ account: "alice" });
    await expect(
      bindOAuthCredential(deps, {
        workspaceId: workspace,
        provider: "unknown",
        credentials: { sessionCookie: session.cookie },
        preview: {},
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      subscriptionAdapter({ credential_type: "oauth", oauth_flow: "chatgpt-device" }),
    ).toBeDefined();
    expect(
      subscriptionAdapter({ credential_type: "api_key", oauth_flow: "chatgpt-device" }),
    ).toBeUndefined();
  });
});

describe("tokens and usage poll", () => {
  const usage = {
    plan_type: "pro",
    rate_limit: {
      primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 1_793_019_600 },
    },
  };

  test("getChatGPTTokens reads the stored session; a missing session yields nothing", async () => {
    const session = await seedSession({ account: "alice" });
    expect(await getChatGPTTokens(deps, session.cookie)).toMatchObject({
      accessToken: `access-${session.sessionId}`,
      accountId: "alice",
    });
    expect(await getChatGPTTokens(deps, await sessionCookie(crypto.randomUUID()))).toBeUndefined();
  });

  test("tokens and the proxy fetch need LWC_SECRET", async () => {
    const session = await seedSession({ account: "alice" });
    const unconfigured = { ...deps, subscriptionSecret: undefined };
    await expect(getChatGPTTokens(unconfigured, session.cookie)).rejects.toThrow("LWC_SECRET");
    expect(() => createChatGPTSubscriptionFetch(unconfigured, session.cookie)).toThrow(
      "LWC_SECRET",
    );
  });

  test("the poll calls wham/usage with the session's token and account", async () => {
    const session = await seedSession({ account: "acct-1" });
    const requests: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url !== CHATGPT_USAGE_URL) return realFetch(input, init);
      requests.push({ url, headers: new Headers(init?.headers) });
      return Response.json(usage);
    }) as unknown as typeof fetch;

    const result = await chatGPTLimitAdapter.poll!(
      pollDeps(),
      { env: [], values: { sessionCookie: session.cookie } },
      Date.now(),
    );

    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer access-${session.sessionId}`);
    expect(requests[0]!.headers.get("chatgpt-account-id")).toBe("acct-1");
    expect(result).toMatchObject({ plan: "pro", meters: [{ id: "codex:primary", used: 12 }] });
  });

  test("a gone session or rejected usage endpoint fails the poll with a status", async () => {
    const gone = await sessionCookie(crypto.randomUUID());
    await expect(
      chatGPTLimitAdapter.poll!(
        pollDeps(),
        { env: [], values: { sessionCookie: gone } },
        Date.now(),
      ),
    ).rejects.toMatchObject({ name: "LimitPollError", status: 401 });
    await expect(
      chatGPTLimitAdapter.poll!(pollDeps(), { env: [], values: {} }, Date.now()),
    ).rejects.toMatchObject({ status: 401 });

    const session = await seedSession({ account: "acct-1" });
    globalThis.fetch = (async () =>
      new Response("slow down", { status: 429 })) as unknown as typeof fetch;
    await expect(
      chatGPTLimitAdapter.poll!(
        pollDeps(),
        { env: [], values: { sessionCookie: session.cookie } },
        Date.now(),
      ),
    ).rejects.toMatchObject({ status: 429 });
  });
});

describe("subscription route", () => {
  const app = () =>
    createApp(async () => ({
      ...services,
      gateway: createGateway({
        ...services.gateway.deps,
        config: { ...services.gateway.deps.config, subscriptionSecret: LWC_SECRET },
      }),
    }));
  const request = (path: string, workspace: string, headers: Headers, init: RequestInit = {}) =>
    app().request(`${CHATGPT_SUBSCRIPTION_PATH}${path}?workspace=${workspace}`, {
      ...init,
      headers,
    });

  function withCookie(base: Headers, lwcCookie: string) {
    const headers = new Headers(base);
    headers.set("cookie", `${base.get("cookie")}; ${lwcCookie}`);
    return headers;
  }

  test("owner only: anonymous, member, stranger and missing workspace get 401", async () => {
    const { owner, member, stranger, workspace } = await setup();
    const session = await seedSession({ account: "alice" });

    for (const headers of [
      new Headers(),
      withCookie(member.headers, session.cookie),
      withCookie(stranger.headers, session.cookie),
    ]) {
      expect((await request("/status", workspace, headers)).status).toBe(401);
    }
    const noWorkspace = await app().request(`${CHATGPT_SUBSCRIPTION_PATH}/status`, {
      headers: withCookie(owner.headers, session.cookie),
    });
    expect(noWorkspace.status).toBe(401);
    expect(await credentialsOf(workspace)).toEqual([]);
  });

  test("without LWC_SECRET the route answers 503 with the reason", async () => {
    const { owner, workspace } = await setup();
    const response = await createApp(async () => ({
      ...services,
      gateway: createGateway({
        ...services.gateway.deps,
        config: { ...services.gateway.deps.config, subscriptionSecret: undefined },
      }),
    })).request(`${CHATGPT_SUBSCRIPTION_PATH}/status?workspace=${workspace}`, {
      headers: owner.headers,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("LWC_SECRET"),
    });
  });

  test("an authenticated status binds the account; logout removes it again", async () => {
    const { owner, workspace } = await setup();
    const session = await seedSession({
      account: "alice",
      email: "alice@chatgpt.test",
      plan: "plus",
    });
    const headers = withCookie(owner.headers, session.cookie);

    const status = await request("/status", workspace, headers);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ status: "authenticated" });

    const credentials = await owner.caller.gateway.credentials.list({ workspace });
    expect(credentials).toMatchObject([
      { provider: OPENAI_CODEX_SLUG, name: "alice@chatgpt.test" },
    ]);
    const [limits] = await owner.caller.gateway.limits.list({ workspace });
    expect(limits).toMatchObject({ plan: "plus", pollable: true });

    // The same status again does not rebind.
    await request("/status", workspace, headers);
    expect(await credentialsOf(workspace)).toHaveLength(1);

    const logout = await request("/logout", workspace, headers, { method: "POST" });
    expect(logout.status).toBe(200);
    expect(await credentialsOf(workspace)).toEqual([]);
    expect((await sessionSecret(session.sessionId)).ok).toBe(false);
  });

  test("a login while a session is connected starts a new session instead of reusing it", async () => {
    const { owner, workspace } = await setup();
    const session = await seedSession({ account: "alice", email: "alice@chatgpt.test" });
    const headers = withCookie(owner.headers, session.cookie);
    await request("/status", workspace, headers);

    // The device-code request itself needs the network; the route must at least not touch the bound session.
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("auth.openai.com")) return realFetch(input, init);
      return Response.json({ device_auth_id: "d1", user_code: "ABCD-EFGH", interval: "5" });
    }) as unknown as typeof fetch;
    await request("/login", workspace, headers, { method: "POST" });

    expect(await credentialsOf(workspace)).toHaveLength(1);
    expect((await sessionSecret(session.sessionId)).ok).toBe(true);
  });
});
