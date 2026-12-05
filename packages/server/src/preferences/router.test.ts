import { expect, test } from "bun:test";
import { MAX_PREFERRED_MODELS } from "contracts/preferences/models";
import { eq } from "drizzle-orm";

import { userPreferences } from "platform/db/schema/preferences";
import { createTestContext, createTestUser } from "../test/auth";
import { appRouter } from "../trpc/router";

async function signedIn() {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  return { id: created.id, db: context.db, caller: appRouter.createCaller(context) };
}

test("pinned and hidden are exclusive, ordered and deduplicated per user", async () => {
  const [alice, bob] = await Promise.all([signedIn(), signedIn()]);
  const { preferences } = alice.caller;

  await preferences.setModelPinned({ model: "openai/gpt-5", pinned: true });
  await preferences.setModelPinned({ model: "anthropic/claude", pinned: true });
  await preferences.setModelPinned({ model: "openai/gpt-5", pinned: true });
  await preferences.setModelHidden({ model: "openai/gpt-5", hidden: true });
  expect(await preferences.get()).toEqual({
    pinnedModels: ["anthropic/claude"],
    hiddenModels: ["openai/gpt-5"],
  });

  await preferences.setModelPinned({ model: "openai/gpt-5", pinned: true });
  await preferences.setModelPinned({ model: "anthropic/claude", pinned: false });
  expect(await preferences.get()).toEqual({ pinnedModels: ["openai/gpt-5"], hiddenModels: [] });
  expect(await bob.caller.preferences.get()).toEqual({ pinnedModels: [], hiddenModels: [] });
});

test("clearing a preference that was never set stores nothing", async () => {
  const alice = await signedIn();

  await alice.caller.preferences.setModelHidden({ model: "openai/gpt-5", hidden: false });
  const rows = await alice.db
    .select()
    .from(userPreferences)
    .where(eq(userPreferences.userId, alice.id));
  expect(rows).toEqual([]);
});

test("a full list refuses new slugs but still accepts repeats and removals", async () => {
  const alice = await signedIn();
  const full = Array.from({ length: MAX_PREFERRED_MODELS }, (_, index) => `model/${index}`);
  await alice.db.insert(userPreferences).values({ userId: alice.id, pinnedModels: full });

  await expect(
    alice.caller.preferences.setModelPinned({ model: "model/new", pinned: true }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await alice.caller.preferences.setModelPinned({ model: "model/0", pinned: true });
  await alice.caller.preferences.setModelPinned({ model: "model/1", pinned: false });
  expect((await alice.caller.preferences.get()).pinnedModels).toHaveLength(
    MAX_PREFERRED_MODELS - 1,
  );
});

test("preferences need a session and a bounded slug", async () => {
  const alice = await signedIn();
  const anonymous = appRouter.createCaller(await createTestContext());

  await expect(anonymous.preferences.get()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(
    alice.caller.preferences.setModelPinned({ model: "", pinned: true }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});
