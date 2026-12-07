import { expect, test } from "bun:test";
import { makeSignature } from "better-auth/crypto";
import { eq } from "drizzle-orm";

import { newId } from "platform/db/id";
import type { Database } from "platform/ports/types";
import { adminAuditEvents, instanceAdmins } from "platform/db/schema/admin";
import { chats } from "platform/db/schema/chats";
import { files } from "platform/db/schema/files";
import { jobs } from "platform/db/schema/jobs";
import { workspaces } from "platform/db/schema/workspaces";

import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { appRouter } from "../trpc/router";
import { grantAdmin, hasInstanceGrant, resolveUserId, revokeAdmin } from "./grants";

type Caller = ReturnType<typeof appRouter.createCaller>;

interface SignedInUser {
  id: string;
  email: string;
  db: Database;
  caller: Caller;
}

async function signedIn(admin = false): Promise<SignedInUser> {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  if (admin) {
    await grantAdmin(context.db, { targetUserId: created.id, actorId: null, source: "cli" });
  }
  return {
    id: created.id,
    email: created.email,
    db: context.db,
    caller: appRouter.createCaller(context),
  };
}

/** The grant table is this suite's alone in the shared test database; clearing it scopes the
 *  sole-admin and rollback scenarios regardless of what earlier runs left behind. */
async function clearGrants(): Promise<Database> {
  const { ports } = await getTestServices();
  await ports.db.delete(instanceAdmins);
  return ports.db;
}

async function findWorkspaceRow(caller: SignedInUser["caller"], id: string) {
  let cursor: { createdAt: number; id: string } | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await caller.admin.workspaces.list({ limit: 200, cursor });
    const found = result.workspaces.find((row) => row.id === id);
    if (found) return found;
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  throw new Error(`workspace ${id} not found in admin list`);
}

async function findUserRow(caller: SignedInUser["caller"], id: string) {
  let cursor: { createdAt: number; id: string } | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await caller.admin.users.list({ limit: 200, cursor });
    const found = result.users.find((row) => row.id === id);
    if (found) return found;
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  throw new Error(`user ${id} not found in admin list`);
}

test("the last admin cannot be revoked through the API, but can with a successor", async () => {
  await clearGrants();
  const sole = await signedIn(true);

  await expect(sole.caller.admin.admins.revoke({ userId: sole.id })).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  expect(await hasInstanceGrant(sole.db, sole.id)).toBe(true);

  const successor = await signedIn(true);
  await sole.caller.admin.admins.revoke({ userId: sole.id });
  expect(await hasInstanceGrant(sole.db, sole.id)).toBe(false);
  expect(await successor.caller.admin.me()).toEqual({ isInstanceAdmin: true });
  await expect(sole.caller.admin.admins.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("a failed audit write rolls the mutation back", async () => {
  const db = await clearGrants();
  const sole = await signedIn(true);

  // A nonexistent actor id violates the audit table's actor foreign key, forcing the audit
  // insert — and with it the whole revocation transaction — to fail.
  await expect(
    revokeAdmin(db, {
      targetUserId: sole.id,
      actorId: "missing-actor",
      source: "cli",
      allowRevokeLast: true,
    }),
  ).rejects.toThrow();
  expect(await hasInstanceGrant(db, sole.id)).toBe(true);
});

test("non-admins and anonymous callers are refused; me answers false for non-admins", async () => {
  const alice = await signedIn();
  expect(await alice.caller.admin.me()).toEqual({ isInstanceAdmin: false });

  const refused: (() => Promise<unknown>)[] = [
    () => alice.caller.admin.admins.list(),
    () => alice.caller.admin.admins.grant({ userId: alice.id }),
    () => alice.caller.admin.admins.revoke({ userId: alice.id }),
    () => alice.caller.admin.users.list({ limit: 10 }),
    () => alice.caller.admin.users.revokeSessions({ userId: alice.id }),
    () => alice.caller.admin.workspaces.list({ limit: 10 }),
    () => alice.caller.admin.jobs.overview(),
    () => alice.caller.admin.storage.overview(),
    () => alice.caller.admin.health(),
    () => alice.caller.admin.audit.list({ limit: 10 }),
  ];
  for (const call of refused) {
    await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
  }

  const anonymous = appRouter.createCaller(await createTestContext());
  await expect(anonymous.admin.me()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(anonymous.admin.users.list({ limit: 10 })).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
});

test("grant works through the procedures, audits, and refuses duplicates and strangers", async () => {
  const root = await signedIn(true);
  const target = await signedIn();

  await root.caller.admin.admins.grant({ userId: target.id });
  expect(await target.caller.admin.me()).toEqual({ isInstanceAdmin: true });
  await expect(root.caller.admin.admins.grant({ userId: target.id })).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  await expect(root.caller.admin.admins.grant({ userId: "no-such-user" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });

  const grants = await root.caller.admin.admins.list();
  const entry = grants.find((row) => row.userId === target.id);
  expect(entry).toMatchObject({
    email: target.email,
    grantedById: root.id,
    grantedByEmail: root.email,
  });

  const audits = await root.db
    .select()
    .from(adminAuditEvents)
    .where(eq(adminAuditEvents.targetId, target.id));
  expect(audits).toContainEqual(
    expect.objectContaining({
      actorId: root.id,
      action: "admin.granted",
      targetType: "user",
      source: "procedure",
    }),
  );
});

test("revocation applies on the next call while ordinary access keeps working", async () => {
  const root = await signedIn(true);
  const target = await signedIn(true);

  await root.caller.admin.admins.revoke({ userId: target.id });

  await expect(target.caller.admin.users.list({ limit: 10 })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await target.caller.admin.me()).toEqual({ isInstanceAdmin: false });
  expect(await target.caller.preferences.get()).toEqual({ pinnedModels: [], hiddenModels: [] });
});

test("an admin who is not a workspace member still gets workspace NOT_FOUND", async () => {
  const owner = await signedIn();
  const admin = await signedIn(true);
  const workspaceId = newId();
  await owner.db.insert(workspaces).values({ id: workspaceId, ownerId: owner.id });

  await expect(admin.caller.workspaces.archive({ workspace: workspaceId })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("reads expose metadata and aggregates only — no sealed, credential, or payload fields", async () => {
  const admin = await signedIn(true);
  const owner = await signedIn();
  const workspaceId = newId();
  await owner.db.insert(workspaces).values({ id: workspaceId, ownerId: owner.id });
  await owner.db.insert(chats).values({
    id: newId(),
    workspaceId,
    userId: owner.id,
    scope: "personal",
    e2eeId: "test-chat",
    keyEpoch: 1,
  });
  const fileId = newId();
  await owner.db.insert(files).values({
    id: fileId,
    uploaderId: owner.id,
    workspaceId,
    size: 2048,
    contentType: "application/octet-stream",
    sha256: "0".repeat(64),
    e2eeFileId: "test-file",
    e2eeParent: "test-chat",
    capsule: Buffer.from("capsule"),
    chatEpoch: 1,
  });
  const deadJobId = newId();
  await admin.db.insert(jobs).values({
    id: deadJobId,
    type: "admin.test.dead",
    payload: { secret: "do-not-leak" },
    state: "dead",
    attempts: 3,
    maxAttempts: 3,
    lastError: "boom secret",
    finishedAt: new Date(),
  });

  const workspace = await findWorkspaceRow(admin.caller, workspaceId);
  expect(workspace).toMatchObject({
    ownerId: owner.id,
    ownerEmail: owner.email,
    memberCount: 0,
    chatCount: 1,
    fileCount: 1,
    storageBytes: 2048,
    archivedAt: null,
  });
  expect(Object.keys(workspace).sort()).toEqual(
    [
      "archivedAt",
      "chatCount",
      "createdAt",
      "fileCount",
      "id",
      "memberCount",
      "ownerEmail",
      "ownerId",
      "storageBytes",
    ].sort(),
  );

  const userRow = await findUserRow(admin.caller, owner.id);
  expect(userRow).toMatchObject({
    email: owner.email,
    ownedWorkspaceCount: 1,
    memberWorkspaceCount: 0,
    sessionCount: 1,
  });
  expect(Object.keys(userRow).sort()).toEqual(
    [
      "createdAt",
      "email",
      "id",
      "memberWorkspaceCount",
      "name",
      "ownedWorkspaceCount",
      "sessionCount",
    ].sort(),
  );

  const overview = await admin.caller.admin.jobs.overview();
  expect(overview.totals.dead).toBeGreaterThanOrEqual(1);
  const dead = overview.recentDead.find((row) => row.id === deadJobId);
  expect(dead).toBeDefined();
  expect(Object.keys(dead ?? {}).sort()).toEqual(
    ["attempts", "createdAt", "finishedAt", "id", "maxAttempts", "type"].sort(),
  );
  expect(JSON.stringify(overview)).not.toContain("do-not-leak");
  expect(JSON.stringify(overview)).not.toContain("boom secret");

  const storage = await admin.caller.admin.storage.overview();
  expect(storage.totalFiles).toBeGreaterThanOrEqual(1);
  expect(storage.byWorkspace).toContainEqual({
    workspaceId,
    fileCount: 1,
    bytes: 2048,
  });
  expect(storage.byUser).toContainEqual(
    expect.objectContaining({ userId: owner.id, email: owner.email, fileCount: 1, bytes: 2048 }),
  );

  const health = await admin.caller.admin.health();
  expect(health).toMatchObject({ status: "ok", postgres: true, valkey: true });
  expect(health.userCount).toBeGreaterThanOrEqual(2);
  expect(health.adminCount).toBeGreaterThanOrEqual(1);
});

test("session revocation ends the target's calls and they can sign in again", async () => {
  const admin = await signedIn(true);
  const target = await signedIn();
  expect(await target.caller.preferences.get()).toEqual({ pinnedModels: [], hiddenModels: [] });

  await admin.caller.admin.users.revokeSessions({ userId: target.id });
  await expect(target.caller.preferences.get()).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  const audits = await admin.db
    .select()
    .from(adminAuditEvents)
    .where(eq(adminAuditEvents.targetId, target.id));
  expect(audits).toContainEqual(
    expect.objectContaining({
      actorId: admin.id,
      action: "admin.sessions_revoked",
      targetType: "user",
      source: "procedure",
    }),
  );

  // A fresh session for the same user works again: revocation is not a ban.
  const { auth } = await getTestServices();
  const context = await auth.$context;
  const session = await context.internalAdapter.createSession(target.id, false);
  const signature = await makeSignature(session.token, context.secret);
  const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
  const again = appRouter.createCaller(await createTestContext(new Headers({ cookie })));
  expect(await again.preferences.get()).toEqual({ pinnedModels: [], hiddenModels: [] });
});

test("the CLI bootstrap path grants with a null actor and resolves ids and emails", async () => {
  const db = await clearGrants();
  const sole = await signedIn();

  expect(await resolveUserId(db, sole.id)).toBe(sole.id);
  expect(await resolveUserId(db, sole.email)).toBe(sole.id);
  expect(await resolveUserId(db, "nobody@nowhere.test")).toBeNull();

  await grantAdmin(db, { targetUserId: sole.id, actorId: null, source: "cli" });
  expect(await hasInstanceGrant(db, sole.id)).toBe(true);

  const audits = await db
    .select()
    .from(adminAuditEvents)
    .where(eq(adminAuditEvents.targetId, sole.id));
  expect(audits).toContainEqual(
    expect.objectContaining({
      actorId: null,
      action: "admin.granted",
      source: "cli",
    }),
  );
});
