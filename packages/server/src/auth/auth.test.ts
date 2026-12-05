import { afterAll, beforeAll, expect, test } from "bun:test";
import { opaqueClient } from "@alkalines/better-auth-opaque/client";
import { createTRPCClient, httpBatchLink, TRPCClientError } from "@trpc/client";
import { createAuthClient } from "better-auth/client";
import { and, eq } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";

import { account, session } from "platform/db/schema/auth";
import { e2eeIdentities } from "platform/db/schema/e2ee";
import { createApp } from "../http/app";
import { PROXY_CLIENT_IP_HEADER, PROXY_SECRET_HEADER } from "platform/http/client-address";
import type { Services } from "../http/services";
import { createTestUser, getTestServices } from "../test/auth";
import { serveForTests } from "../test/http";
import { testEnv } from "../test/services";
import type { AppRouter } from "../trpc/router";
import { CLIENT_IP_HEADER, MAX_AUTH_REQUEST_BYTES } from "platform/auth/ingress";
import { issuePasswordResetLink } from "platform/auth/password-reset";
import { readSession } from "platform/auth/session";

/*
 * End to end over HTTP: the Better Auth and OPAQUE clients against `createApp` on a real socket,
 * Postgres and Valkey. Registrations run the production key stretching (`rfc-recommended`): one
 * client-side Argon2id derivation takes about 2 s and 2.2 GB on a development machine, so each
 * OPAQUE step below gets a generous timeout and the suite keeps the number of derivations small.
 */
const OPAQUE_STEP_MS = 30_000;

let services: Services;
let server: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(async () => {
  services = await getTestServices();
  server = serveForTests(createApp(async () => services).fetch);
  origin = `http://localhost:${server.port}`;
});

afterAll(async () => {
  await server.stop(true);
});

/** Random, well-formed base64url bytes; contents are irrelevant to the server. */
function b64(length: number) {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(length)));
}

function newKeys() {
  return {
    v: 1,
    kind: "new-keys",
    passwordWrapper: b64(79),
    recoveryWrapper: b64(79),
    identity: {
      keyId: b64(16),
      suite: 1,
      encryptionPublicKey: b64(1216),
      signingPublicKey: b64(32),
      secrets: b64(111),
      selfSignature: b64(64),
    },
  };
}

let browsers = 0;

/**
 * A browser on the web app's origin: keeps its cookies, sends `Origin: SITE_URL`, and reaches the
 * server through the trusted proxy path with its own client address, so the per-address rate
 * limits of different tests never share a bucket.
 */
function browser() {
  browsers += 1;
  const address = `198.51.100.${browsers}`;
  const cookies = new Map<string, string>();

  /** What the browser (behind the web app's proxy) sends with every request. */
  function requestHeaders() {
    const headers: Record<string, string> = {
      origin: testEnv.SITE_URL,
      [PROXY_SECRET_HEADER]: testEnv.AUTH_PROXY_SECRET!,
      [PROXY_CLIENT_IP_HEADER]: address,
    };
    if (cookies.size > 0) {
      headers.cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    }
    return headers;
  }

  async function send(input: string | URL | Request, init?: RequestInit) {
    const request = input instanceof Request ? input : new Request(input.toString(), init);
    const headers = new Headers(request.headers);
    for (const [name, value] of Object.entries(requestHeaders())) headers.set(name, value);

    const response = await fetch(new Request(request, { headers }));
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";", 1)[0]!;
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (value === "" || /max-age=0/i.test(line)) cookies.delete(name);
      else cookies.set(name, value);
    }
    return response;
  }

  const auth = createAuthClient({
    baseURL: origin,
    plugins: [opaqueClient()],
    fetchOptions: { customFetchImpl: send },
  });
  const trpc = createTRPCClient<AppRouter>({
    links: [httpBatchLink({ url: `${origin}/api/trpc`, headers: requestHeaders })],
  });
  return { auth, trpc, address, cookies };
}

function uniqueEmail() {
  return `user-${crypto.randomUUID()}@test.radium`;
}

/** A user created before encryption: a classic `credential` account with a hashed password. */
async function seedClassicUser(password: string) {
  const context = await services.auth.$context;
  const email = uniqueEmail();
  const user = await context.internalAdapter.createUser(
    { email, name: "Classic User", emailVerified: false },
    { method: "admin" },
  );
  await context.internalAdapter.linkAccount({
    userId: user.id,
    providerId: "credential",
    accountId: user.id,
    password: await context.password.hash(password),
  });
  return { id: user.id, email };
}

async function providersOf(userId: string) {
  const rows = await services.ports.db
    .select({ providerId: account.providerId })
    .from(account)
    .where(eq(account.userId, userId));
  return rows.map((row) => row.providerId).sort();
}

async function activeKeyIds(userId: string) {
  const rows = await services.ports.db
    .select({ keyId: e2eeIdentities.keyId })
    .from(e2eeIdentities)
    .where(and(eq(e2eeIdentities.userId, userId), eq(e2eeIdentities.status, "active")));
  return rows.map((row) => row.keyId);
}

test(
  "OPAQUE sign-up with a key bundle signs in, serves session procedures and returns the bundle",
  async () => {
    const email = uniqueEmail();
    const keys = newKeys();
    const first = browser();

    const signUp = await first.auth.signUp.opaque({
      email,
      password: "correct horse battery staple",
      name: "Alice",
      payload: () => keys,
    });
    expect(signUp.error).toBeNull();
    expect(first.cookies.size).toBeGreaterThan(0);

    const status = await first.trpc.e2ee.myKeyStatus.query();
    expect(status).toMatchObject({ state: "ready", keyId: keys.identity.keyId });
    // Sign-up created the personal workspace in the same transaction.
    expect(await first.trpc.workspaces.list.query()).toMatchObject([
      { role: "owner", sealedName: null, keyEpoch: null },
    ]);

    const second = browser();
    const signIn = await second.auth.signIn.opaque({
      email,
      password: "correct horse battery staple",
    });
    expect(signIn.error).toBeNull();
    expect(signIn.data?.payload).toEqual({
      v: 1,
      passwordWrapper: keys.passwordWrapper,
      identity: keys.identity,
    });

    const wrong = await browser().auth.signIn.opaque({ email, password: "wrong password" });
    expect(wrong.error?.code).toBe("INVALID_CREDENTIALS");
  },
  OPAQUE_STEP_MS * 3,
);

test(
  "sign-up without a key bundle is refused and leaves no user behind",
  async () => {
    const email = uniqueEmail();
    const result = await browser().auth.signUp.opaque({
      email,
      password: "a long password",
      name: "X",
    });

    expect(result.error?.code).toBe("INVALID_PAYLOAD");
    const context = await services.auth.$context;
    expect(await context.internalAdapter.findUserByEmail(email)).toBeNull();
  },
  OPAQUE_STEP_MS,
);

test(
  "a classic account is routed to the classic form, attaches an OPAQUE credential with new keys and loses the classic one",
  async () => {
    const user = await seedClassicUser("old classic password");
    const client = browser();

    // The web form tries OPAQUE first; the classic-only answer sends it to `/sign-in/email`.
    const routed = await client.auth.signIn.opaque({
      email: user.email,
      password: "old classic password",
    });
    expect(routed.error?.code).toBe("CLASSIC_CREDENTIAL");

    const classic = await client.auth.signIn.email({
      email: user.email,
      password: "old classic password",
    });
    expect(classic.error).toBeNull();
    expect(await providersOf(user.id)).toEqual(["credential"]);

    const keys = newKeys();
    const attached = await client.auth.opaque.attachCredential({
      currentPassword: "old classic password",
      newPassword: "new opaque password",
      payload: () => keys,
    });
    expect(attached.error).toBeNull();
    expect(await providersOf(user.id)).toEqual(["opaque"]);
    expect(await activeKeyIds(user.id)).toEqual([keys.identity.keyId]);

    // The replacement session set by attach serves session procedures.
    expect(await client.trpc.e2ee.myKeyStatus.query()).toMatchObject({ state: "ready" });

    const classicAgain = await browser().auth.signIn.email({
      email: user.email,
      password: "old classic password",
    });
    expect(classicAgain.error).not.toBeNull();

    // Migrated: OPAQUE sign-in works and no longer answers with the classic hint.
    const migrated = await browser().auth.signIn.opaque({
      email: user.email,
      password: "new opaque password",
    });
    expect(migrated.error).toBeNull();
  },
  OPAQUE_STEP_MS * 4,
);

test(
  "an operator-issued reset link resets the password and keeps the account keys",
  async () => {
    const email = uniqueEmail();
    const keys = newKeys();
    const owner = browser();
    const signUp = await owner.auth.signUp.opaque({
      email,
      password: "forgotten password",
      name: "Reset",
      payload: () => keys,
    });
    expect(signUp.error).toBeNull();
    const userId = signUp.data!.user.id;

    const issued = await issuePasswordResetLink(services.auth, email);
    if (issued.status !== "issued") throw new Error("expected a reset link");
    expect(issued.url.startsWith(`${testEnv.SITE_URL}/auth/reset-password#token=`)).toBe(true);
    const token = new URL(issued.url).hash.slice("#token=".length);

    const resetter = browser();
    const verified = await resetter.auth.opaque.verifyResetToken({ token });
    expect(verified.data?.payload).toEqual({
      v: 1,
      recoveryWrapper: keys.recoveryWrapper,
      identity: keys.identity,
    });

    // Recovery-key path: same identity, AMK rewrapped under the new password.
    const reset = await resetter.auth.opaque.resetPassword({
      token,
      newPassword: "remembered password",
      payload: () => ({
        v: 1,
        kind: "rewrap",
        passwordWrapper: b64(79),
        keyId: keys.identity.keyId,
      }),
    });
    expect(reset.error).toBeNull();
    expect(await activeKeyIds(userId)).toEqual([keys.identity.keyId]);

    // Every session of the user was revoked by the reset.
    await expect(owner.trpc.e2ee.myKeyStatus.query()).rejects.toThrow("Not signed in.");
    const reused = await browser().auth.opaque.verifyResetToken({ token });
    expect(reused.error).not.toBeNull();

    expect(await issuePasswordResetLink(services.auth, uniqueEmail())).toEqual({
      status: "not-found",
    });
  },
  OPAQUE_STEP_MS * 2,
);

test("session procedures refuse callers without a session", async () => {
  const error = await browser()
    .trpc.e2ee.myKeyStatus.query()
    .catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(TRPCClientError);
  expect((error as TRPCClientError<AppRouter>).data?.code).toBe("UNAUTHORIZED");
});

test("OPAQUE POSTs from a foreign or missing Origin are refused", async () => {
  const variants: Record<string, string>[] = [{ origin: "https://attacker.example" }, {}];
  for (const headers of variants) {
    const response = await fetch(`${origin}/api/auth/sign-in/opaque/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ email: "a@test.radium", loginRequest: "AAAA" }),
    });
    expect(response.status).toBe(403);
  }
});

test("auth bodies over the limit are refused before parsing, declared or streamed", async () => {
  const oversized = new Uint8Array(MAX_AUTH_REQUEST_BYTES + 1);
  const declared = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: testEnv.SITE_URL, "content-type": "application/json" },
    body: oversized,
  });
  expect(declared.status).toBe(413);

  const streamed = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: testEnv.SITE_URL, "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(oversized);
        controller.close();
      },
    }),
  });
  expect(streamed.status).toBe(413);
});

test("only a request carrying the proxy secret can name the client address", async () => {
  const user = await seedClassicUser("classic password");

  async function signInWith(headers: Record<string, string>) {
    const response = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: testEnv.SITE_URL, "content-type": "application/json", ...headers },
      body: JSON.stringify({ email: user.email, password: "classic password" }),
    });
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as { token: string };
    const [row] = await services.ports.db
      .select({ ipAddress: session.ipAddress })
      .from(session)
      .where(eq(session.token, token));
    return row?.ipAddress;
  }

  const spoofed = await signInWith({
    [CLIENT_IP_HEADER]: "203.0.113.9",
    [PROXY_SECRET_HEADER]: "guessed-secret",
    [PROXY_CLIENT_IP_HEADER]: "203.0.113.9",
    "x-forwarded-for": "203.0.113.9",
  });
  expect(spoofed).not.toBe("203.0.113.9");
  expect(spoofed).toBeTruthy();

  const proxied = await signInWith({
    [PROXY_SECRET_HEADER]: testEnv.AUTH_PROXY_SECRET!,
    [PROXY_CLIENT_IP_HEADER]: "192.0.2.44",
  });
  expect(proxied).toBe("192.0.2.44");
});

test("a session lost from Valkey is still read from Postgres", async () => {
  const user = await createTestUser();
  const cookie = decodeURIComponent(user.headers.get("cookie")!.split("=").slice(1).join("="));
  const token = cookie.slice(0, cookie.lastIndexOf("."));

  // Simulates an evicted or flushed key; Postgres stays the system of record.
  expect(await services.ports.kv.delete(`auth:${token}`)).toBe(1);
  expect((await readSession(services.auth, user.headers))?.identity.id).toBe(user.id);
});
