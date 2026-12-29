import { beforeAll, describe, expect, test } from "bun:test";
import { MAX_OWNED_WORKSPACES } from "contracts/workspaces/workspace";
import { fromBase64Url, toBase64Url } from "radium-crypto";

import { newId } from "platform/db/id";
import { workspaces } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";
import { createTestContext, createTestUser } from "../test/auth";
import { useKeyEpoch } from "../test/e2ee";
import { sealName } from "../test/sealed-name";
import { appRouter } from "../trpc/router";

type Caller = ReturnType<typeof appRouter.createCaller>;
type User = { id: string; email: string; caller: Caller };

let db: Database;
let anonymous: Caller;

async function signedIn(): Promise<User> {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  db = context.db;
  return { id: created.id, email: created.email, caller: appRouter.createCaller(context) };
}

/** An owner with two active workspaces (so one can be archived) and a member of the first. */
async function team() {
  const [owner, member, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
  const { id: shared } = await owner.caller.workspaces.create();
  const { id: second } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace: shared, email: member.email });
  return { owner, member, stranger, shared, second };
}

beforeAll(async () => {
  anonymous = appRouter.createCaller(await createTestContext());
});

describe("list and create", () => {
  test("owners and members list the workspace with their role; others do not", async () => {
    const { owner, member, stranger, shared, second } = await team();

    const owned = await owner.caller.workspaces.list();
    expect(owned.map((workspace) => [workspace.id, workspace.role])).toEqual([
      [shared, "owner"],
      [second, "owner"],
    ]);
    expect(owned[0]).toMatchObject({ color: null, sealedName: null, keyEpoch: null });
    expect(await member.caller.workspaces.list()).toMatchObject([{ id: shared, role: "member" }]);
    expect(await stranger.caller.workspaces.list()).toEqual([]);
    await expect(anonymous.workspaces.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  test("an owner cannot create more workspaces than the cap, archived ones included", async () => {
    const owner = await signedIn();
    await db.insert(workspaces).values(
      Array.from({ length: MAX_OWNED_WORKSPACES - 1 }, (_, index) => ({
        id: newId(),
        ownerId: owner.id,
        archivedAt: index === 0 ? new Date() : null,
      })),
    );

    await owner.caller.workspaces.create();
    await expect(owner.caller.workspaces.create()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });
});

describe("archive and restore", () => {
  test("only the owner archives; the last active workspace stays", async () => {
    const { owner, member, stranger, shared, second } = await team();

    await expect(member.caller.workspaces.archive({ workspace: shared })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(stranger.caller.workspaces.archive({ workspace: shared })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await owner.caller.workspaces.archive({ workspace: shared });
    await expect(owner.caller.workspaces.archive({ workspace: second })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });

  test("archived workspaces disappear for everyone until the owner restores them", async () => {
    const { owner, member, shared } = await team();
    await owner.caller.workspaces.archive({ workspace: shared });

    expect((await owner.caller.workspaces.list()).map((row) => row.id)).not.toContain(shared);
    expect(await member.caller.workspaces.list()).toEqual([]);
    expect(await owner.caller.workspaces.listArchived()).toMatchObject([
      { id: shared, role: "owner" },
    ]);
    expect(await member.caller.workspaces.listArchived()).toEqual([]);
    await expect(member.caller.workspaces.settings({ workspace: shared })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await expect(member.caller.workspaces.restore({ workspace: shared })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await owner.caller.workspaces.restore({ workspace: shared });
    expect(await member.caller.workspaces.list()).toMatchObject([{ id: shared, role: "member" }]);
  });
});

describe("appearance", () => {
  test("only the owner sets a supported color", async () => {
    const { owner, member, shared } = await team();

    await owner.caller.workspaces.setColor({ workspace: shared, color: "teal" });
    expect(await member.caller.workspaces.list()).toMatchObject([{ id: shared, color: "teal" }]);
    await expect(
      member.caller.workspaces.setColor({ workspace: shared, color: "red" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      owner.caller.workspaces.setColor({ workspace: shared, color: "chartreuse" as "red" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("a sealed name needs workspace keys and the current epoch", async () => {
    const { owner, shared } = await team();
    const name = await sealName({
      table: "workspaces",
      record: shared,
      workspace: shared,
      epoch: 1,
      name: "Research",
    });

    await expect(
      owner.caller.workspaces.setName({ workspace: shared, name, expected: null }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await useKeyEpoch(db, shared, 2);
    await expect(
      owner.caller.workspaces.setName({ workspace: shared, name, expected: null }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("sealed names are a compare-and-set that members cannot write", async () => {
    const { owner, member, shared } = await team();
    await useKeyEpoch(db, shared, 1);
    const seal = (text: string) =>
      sealName({ table: "workspaces", record: shared, workspace: shared, epoch: 1, name: text });
    const first = await seal("Research");
    const second = await seal("Lab");

    await owner.caller.workspaces.setName({ workspace: shared, name: first, expected: null });
    expect(await member.caller.workspaces.list()).toMatchObject([{ sealedName: first }]);

    // A writer that opened the default name (or any stale one) is refused.
    await expect(
      owner.caller.workspaces.setName({ workspace: shared, name: second, expected: null }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await owner.caller.workspaces.setName({ workspace: shared, name: second, expected: first });
    expect(await owner.caller.workspaces.list()).toMatchObject([{ sealedName: second }, {}]);

    await expect(
      member.caller.workspaces.setName({ workspace: shared, name: first, expected: second }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("a box that is not a capsule plus envelope is refused", async () => {
    const { owner, shared } = await team();
    await useKeyEpoch(db, shared, 1);
    const name = await sealName({
      table: "workspaces",
      record: shared,
      workspace: shared,
      epoch: 1,
      name: "x",
    });

    const bytes = fromBase64Url(name.box);
    const unknownSuite = bytes.slice();
    unknownSuite[0] = 99;
    for (const box of [
      toBase64Url(bytes.subarray(0, 1000)),
      toBase64Url(unknownSuite),
      "not-base64-at-all",
    ]) {
      await expect(
        owner.caller.workspaces.setName({
          workspace: shared,
          name: { ...name, box },
          expected: null,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });
});

describe("members", () => {
  test("the owner lists, adds and removes members; members and others cannot", async () => {
    const { owner, member, stranger, shared } = await team();

    expect(await owner.caller.workspaces.members({ workspace: shared })).toEqual([
      { userId: owner.id, email: owner.email, name: "Test User", role: "owner" },
      { userId: member.id, email: member.email, name: "Test User", role: "member" },
    ]);
    await expect(member.caller.workspaces.members({ workspace: shared })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      member.caller.workspaces.addMember({ workspace: shared, email: stranger.email }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      stranger.caller.workspaces.removeMember({ workspace: shared, userId: member.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await owner.caller.workspaces.removeMember({ workspace: shared, userId: member.id });
    expect(await member.caller.workspaces.list()).toEqual([]);
    await expect(member.caller.workspaces.settings({ workspace: shared })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("adding is by existing email, case-insensitive and idempotent; the owner is implicit", async () => {
    const { owner, stranger, shared } = await team();

    await expect(
      owner.caller.workspaces.addMember({ workspace: shared, email: "nobody@test.radium" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      owner.caller.workspaces.addMember({ workspace: shared, email: owner.email }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const shouted = ` ${stranger.email.toUpperCase()} `;
    await owner.caller.workspaces.addMember({ workspace: shared, email: shouted });
    await owner.caller.workspaces.addMember({ workspace: shared, email: stranger.email });
    expect(await owner.caller.workspaces.members({ workspace: shared })).toHaveLength(3);
  });

  test("members of an encrypted workspace cannot be removed without key rotation", async () => {
    const { owner, member, shared } = await team();
    await useKeyEpoch(db, shared, 1);

    await expect(
      owner.caller.workspaces.removeMember({ workspace: shared, userId: member.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await member.caller.workspaces.list()).toMatchObject([{ id: shared }]);
  });
});

describe("settings", () => {
  test("members read the defaults, never the owner-only configuration", async () => {
    const { member, shared } = await team();

    const settings = await member.caller.workspaces.settings({ workspace: shared });
    expect(settings).toEqual({
      defaultModel: null,
      titleModel: null,
      titleDecisionsModel: null,
      openUiRepairModel: null,
      enableChainOfThought: true,
      builtinToolSets: [],
      disabledBuiltinToolSets: [],
      mcpServers: [],
      workerTools: [],
      systemPrompt: { enabled: true, modelIdentity: true },
      responseFormat: "openui",
      openUiHtmlView: false,
    });
  });

  test("the owner changes some fields and keeps the rest; members cannot", async () => {
    const { owner, member, shared } = await team();

    await owner.caller.workspaces.updateSettings({ workspace: shared, workerTools: ["bash"] });
    await owner.caller.workspaces.updateSettings({
      workspace: shared,
      enableChainOfThought: false,
      systemPrompt: { enabled: true, modelIdentity: false },
      responseFormat: "markdown",
      openUiHtmlView: true,
    });
    expect(await member.caller.workspaces.settings({ workspace: shared })).toMatchObject({
      enableChainOfThought: false,
      workerTools: ["bash"],
      systemPrompt: { enabled: true, modelIdentity: false },
      responseFormat: "markdown",
      openUiHtmlView: true,
    });

    await expect(
      member.caller.workspaces.updateSettings({ workspace: shared, enableChainOfThought: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      owner.caller.workspaces.updateSettings({ workspace: shared, workerTools: ["bash", "bash"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
