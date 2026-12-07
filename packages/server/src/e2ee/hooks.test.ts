import { beforeAll, expect, test } from "bun:test";
import type { OpaqueHookContext } from "@alkalines/better-auth-opaque";
import { eq } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";

import { e2eeIdentities, e2eeKeyBundles } from "platform/db/schema/e2ee";
import type { Services } from "../http/services";
import { createTestUser, getTestServices } from "../test/auth";
import { createOpaqueHooks } from "./hooks";

let services: Services;

beforeAll(async () => {
  services = await getTestServices();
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

function rewrap(keyId: string) {
  return { v: 1, kind: "rewrap", passwordWrapper: b64(79), keyId };
}

/**
 * Drives the real hooks the way the plugin does, against a stand-in account record whose
 * credential version the test controls (the hooks read it through `findAccounts`).
 */
function opaqueAccount(userId: string) {
  let version: string | null = null;
  const endpoint = {
    context: {
      internalAdapter: {
        findAccounts: async () => [
          { providerId: "opaque", userId, opaqueCredentialVersion: version },
        ],
      },
    },
  } as unknown as OpaqueHookContext;
  const hooks = createOpaqueHooks(services.ports.db);

  /** validate → commit → switch → activate, as `replaceCredential`/sign-up run them. */
  async function register(
    flow: "sign-up" | "change-password" | "reset-password",
    next: string,
    payload: unknown,
    options: { activate?: boolean } = {},
  ) {
    await hooks.validatePayload!({ payload, flow, userId }, endpoint);
    await hooks.commitPayload!({ userId, credentialVersion: next, payload, flow }, endpoint);
    const previous = version;
    version = next;
    if (options.activate ?? true) {
      await hooks.activatePayload!(
        { userId, credentialVersion: next, previousCredentialVersion: previous, flow },
        endpoint,
      );
    }
  }

  return {
    hooks,
    endpoint,
    register,
    get version() {
      return version;
    },
    load: (flow: "sign-in" | "reset-password") =>
      hooks.loadPayload!({ userId, credentialVersion: version!, flow }, endpoint),
  };
}

async function identities(userId: string) {
  return services.ports.db.select().from(e2eeIdentities).where(eq(e2eeIdentities.userId, userId));
}

async function bundleVersions(userId: string) {
  const rows = await services.ports.db
    .select({ version: e2eeKeyBundles.credentialVersion })
    .from(e2eeKeyBundles)
    .where(eq(e2eeKeyBundles.userId, userId));
  return rows.map((row) => row.version).sort();
}

test("commit is idempotent per credential version and refuses a different bundle for it", async () => {
  const alice = await createTestUser();
  const { hooks, endpoint } = opaqueAccount(alice.id);
  const payload = newKeys();
  const commit = (body: unknown) =>
    hooks.commitPayload!(
      { userId: alice.id, credentialVersion: "v1", payload: body, flow: "sign-up" },
      endpoint,
    );

  await commit(payload);
  await commit(structuredClone(payload));
  expect(await bundleVersions(alice.id)).toEqual(["v1"]);
  expect(await identities(alice.id)).toHaveLength(1);

  await expect(commit({ ...payload, passwordWrapper: b64(79) })).rejects.toThrow();
  await expect(commit(newKeys())).rejects.toThrow();
  expect(await identities(alice.id)).toHaveLength(1);
});

test("a new-keys commit cannot adopt another user's key id", async () => {
  const [alice, mallory] = await Promise.all([createTestUser(), createTestUser()]);
  const payload = newKeys();
  await opaqueAccount(alice.id).register("sign-up", "a1", payload);

  await expect(opaqueAccount(mallory.id).register("sign-up", "m1", payload)).rejects.toThrow();
  expect(await identities(mallory.id)).toEqual([]);
});

test("rewrap keeps only the current identity: foreign and retired key ids are refused", async () => {
  const [aliceUser, bobUser] = await Promise.all([createTestUser(), createTestUser()]);
  const alice = opaqueAccount(aliceUser.id);
  const first = newKeys();
  await alice.register("sign-up", "v1", first);

  const bobKeys = newKeys();
  await opaqueAccount(bobUser.id).register("sign-up", "b1", bobKeys);
  await expect(
    alice.register("change-password", "v2", rewrap(bobKeys.identity.keyId)),
  ).rejects.toThrow();
  await expect(alice.register("change-password", "v2", rewrap(b64(16)))).rejects.toThrow();

  // Reset with new keys retires the first identity; it can no longer be kept by a rewrap.
  await alice.register("reset-password", "v2", newKeys());
  await expect(
    alice.register("change-password", "v3", rewrap(first.identity.keyId)),
  ).rejects.toThrow();
  expect(alice.version).toBe("v2");
});

test("activation deletes only the previous bundle and retires a replaced identity", async () => {
  const user = await createTestUser();
  const alice = opaqueAccount(user.id);
  const first = newKeys();
  await alice.register("sign-up", "v1", first);

  await alice.register("change-password", "v2", rewrap(first.identity.keyId));
  expect(await bundleVersions(user.id)).toEqual(["v2"]);
  expect((await identities(user.id)).map((row) => row.status)).toEqual(["active"]);

  // A concurrent flow committed against v2 but has not switched: activation must leave it.
  await alice.hooks.commitPayload!(
    {
      userId: user.id,
      credentialVersion: "racing",
      payload: rewrap(first.identity.keyId),
      flow: "change-password",
    },
    alice.endpoint,
  );

  const replacement = newKeys();
  await alice.register("reset-password", "v3", replacement);
  expect(await bundleVersions(user.id)).toEqual(["racing", "v3"]);

  const rows = await identities(user.id);
  const byKey = new Map(rows.map((row) => [row.keyId, row]));
  expect(rows).toHaveLength(2);
  expect(byKey.get(first.identity.keyId)?.status).toBe("retired");
  expect(byKey.get(first.identity.keyId)?.retiredAt).toBeInstanceOf(Date);
  expect(byKey.get(replacement.identity.keyId)?.status).toBe("active");
});

test("loadPayload returns exactly the account's version and finishes a failed activation", async () => {
  const user = await createTestUser();
  const alice = opaqueAccount(user.id);
  const first = newKeys();
  await alice.register("sign-up", "v1", first);

  // Activation threw after the switch: v2's new identity is still pending, v1's bundle remains.
  const replacement = newKeys();
  await alice.register("reset-password", "v2", replacement, { activate: false });
  expect(await bundleVersions(user.id)).toEqual(["v1", "v2"]);

  expect(await alice.load("sign-in")).toEqual({
    v: 1,
    passwordWrapper: replacement.passwordWrapper,
    identity: replacement.identity,
  });

  const byKey = new Map((await identities(user.id)).map((row) => [row.keyId, row.status]));
  expect(byKey.get(replacement.identity.keyId)).toBe("active");
  expect(byKey.get(first.identity.keyId)).toBe("retired");
});

test("reset verify returns the current identity with its recovery wrapper", async () => {
  const user = await createTestUser();
  const alice = opaqueAccount(user.id);
  const keys = newKeys();
  await alice.register("sign-up", "v1", keys);
  await alice.register("change-password", "v2", rewrap(keys.identity.keyId));

  expect(await alice.load("reset-password")).toEqual({
    v: 1,
    recoveryWrapper: keys.recoveryWrapper,
    identity: keys.identity,
  });
});

test("concurrent activations leave exactly one active identity", async () => {
  const user = await createTestUser();
  const alice = opaqueAccount(user.id);
  await alice.register("sign-up", "v1", newKeys());

  // Two resets with new keys committed against v1; both activations race after their switches.
  const second = newKeys();
  const third = newKeys();
  await alice.register("reset-password", "v2", second, { activate: false });
  await alice.register("reset-password", "v3", third, { activate: false });
  await Promise.all([
    alice.hooks.activatePayload!(
      {
        userId: user.id,
        credentialVersion: "v2",
        previousCredentialVersion: "v1",
        flow: "reset-password",
      },
      alice.endpoint,
    ),
    alice.hooks.activatePayload!(
      {
        userId: user.id,
        credentialVersion: "v3",
        previousCredentialVersion: "v2",
        flow: "reset-password",
      },
      alice.endpoint,
    ),
  ]);

  // Whichever runs first, the latest switch (v3) ends up the only active identity.
  const active = (await identities(user.id)).filter((row) => row.status === "active");
  expect(active.map((row) => row.keyId)).toEqual([third.identity.keyId]);
});
