import { beforeAll, describe, expect, test } from "bun:test";
import { MAX_PROJECTS_PER_WORKSPACE } from "contracts/projects/project";
import { eq } from "drizzle-orm";

import { user } from "../db/schema/auth";
import { newId } from "../db/id";
import { projects } from "../db/schema/projects";
import { workspaces } from "../db/schema/workspaces";
import type { Database } from "../ports/types";
import { createTestContext, createTestUser } from "../test/auth";
import { sealName } from "../test/sealed-name";
import { appRouter } from "../trpc/router";

type Caller = ReturnType<typeof appRouter.createCaller>;

let db: Database;

async function signedIn() {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  db = context.db;
  return { id: created.id, email: created.email, caller: appRouter.createCaller(context) };
}

/** An owner, two members and an outsider around one workspace. */
async function team() {
  const [owner, creator, other, stranger] = await Promise.all([
    signedIn(),
    signedIn(),
    signedIn(),
    signedIn(),
  ]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: creator.email });
  await owner.caller.workspaces.addMember({ workspace, email: other.email });
  return { owner, creator, other, stranger, workspace };
}

let anonymous: Caller;

beforeAll(async () => {
  anonymous = appRouter.createCaller(await createTestContext());
});

describe("projects", () => {
  test("members create and list; the creator and the owner manage", async () => {
    const { owner, creator, other, stranger, workspace } = await team();
    const { id: project } = await creator.caller.projects.create({ workspace, color: "lime" });

    expect(await creator.caller.projects.list({ workspace })).toMatchObject([
      { id: project, color: "lime", sealedName: null, canManage: true },
    ]);
    expect(await owner.caller.projects.list({ workspace })).toMatchObject([{ canManage: true }]);
    expect(await other.caller.projects.list({ workspace })).toMatchObject([{ canManage: false }]);
    await expect(stranger.caller.projects.list({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(anonymous.projects.list({ workspace })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    await expect(
      other.caller.projects.setColor({ workspace, project, color: "red" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(other.caller.projects.remove({ workspace, project })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await owner.caller.projects.setColor({ workspace, project, color: "red" });
    await creator.caller.projects.remove({ workspace, project });
    expect(await owner.caller.projects.list({ workspace })).toEqual([]);
  });

  test("a Project is only reachable through its own workspace", async () => {
    const { owner, workspace } = await team();
    const { id: elsewhere } = await owner.caller.workspaces.create();
    const { id: project } = await owner.caller.projects.create({ workspace });

    await expect(
      owner.caller.projects.remove({ workspace: elsewhere, project }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await owner.caller.projects.list({ workspace })).toHaveLength(1);
  });

  test("removed members lose management of the Projects they created", async () => {
    const { owner, creator, workspace } = await team();
    const { id: project } = await creator.caller.projects.create({ workspace });

    await owner.caller.workspaces.removeMember({ workspace, userId: creator.id });
    await expect(creator.caller.projects.remove({ workspace, project })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await owner.caller.projects.list({ workspace })).toMatchObject([{ id: project }]);
  });

  test("a deleted creator leaves the Project to the owner", async () => {
    const { owner, creator, other, workspace } = await team();
    const { id: project } = await creator.caller.projects.create({ workspace });

    await db.delete(user).where(eq(user.id, creator.id));
    expect(await other.caller.projects.list({ workspace })).toMatchObject([
      { id: project, canManage: false },
    ]);
    await owner.caller.projects.setColor({ workspace, project, color: "sky" });
  });

  test("a workspace holds at most the cap of Projects", async () => {
    const { owner, workspace } = await team();
    await db.insert(projects).values(
      Array.from({ length: MAX_PROJECTS_PER_WORKSPACE - 1 }, () => ({
        id: newId(),
        workspaceId: workspace,
        userId: owner.id,
      })),
    );

    await owner.caller.projects.create({ workspace });
    await expect(owner.caller.projects.create({ workspace })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });

  test("sealed names follow the workspace epoch and compare-and-set", async () => {
    const { owner, creator, other, workspace } = await team();
    const { id: project } = await creator.caller.projects.create({ workspace });
    const seal = (name: string, epoch = 1) =>
      sealName({ table: "projects", record: project, workspace, epoch, name });
    const first = await seal("Launch");

    await expect(
      creator.caller.projects.setName({ workspace, project, name: first, expected: null }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await db.update(workspaces).set({ keyEpoch: 1 }).where(eq(workspaces.id, workspace));
    await creator.caller.projects.setName({ workspace, project, name: first, expected: null });
    expect(await other.caller.projects.list({ workspace })).toMatchObject([{ sealedName: first }]);

    const second = await seal("Relaunch");
    await expect(
      owner.caller.projects.setName({ workspace, project, name: second, expected: null }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      other.caller.projects.setName({ workspace, project, name: second, expected: first }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await db.update(workspaces).set({ keyEpoch: 2 }).where(eq(workspaces.id, workspace));
    await expect(
      owner.caller.projects.setName({ workspace, project, name: second, expected: first }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await owner.caller.projects.setName({
      workspace,
      project,
      name: await seal("Relaunch", 2),
      expected: first,
    });
  });
});
