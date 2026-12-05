import { beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { randomBytes, recoveryWrapperStatement, sha256, sign, toBase64Url } from "radium-crypto";

import { e2eeIdentities, e2eeJoinRequests, e2eeWorkspaceGrants } from "platform/db/schema/e2ee";
import { workspaces } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";
import { createTestContext, createTestUser } from "../test/auth";
import {
  createIdentity,
  fakeSealedKey,
  signedGrant,
  type TestIdentity,
  TestWorkspaceKeys,
} from "../test/e2ee";
import { sealName } from "../test/sealed-name";
import { appRouter } from "../trpc/router";

type Caller = ReturnType<typeof appRouter.createCaller>;
type User = { id: string; email: string; caller: Caller; identity: TestIdentity };

let db: Database;
let anonymous: Caller;

async function signedIn(): Promise<User> {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  db = context.db;
  return {
    id: created.id,
    email: created.email,
    caller: appRouter.createCaller(context),
    identity: await createIdentity(context.db, created.id),
  };
}

/** Owner, two members and a stranger, all with identities, in a keyless workspace. */
async function team() {
  const [owner, member, second, stranger] = await Promise.all([
    signedIn(),
    signedIn(),
    signedIn(),
    signedIn(),
  ]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  await owner.caller.workspaces.addMember({ workspace, email: second.email });
  const keys = new TestWorkspaceKeys(workspace, owner.identity);
  return { owner, member, second, stranger, workspace, keys };
}

/** {@link team} with epoch 1 bootstrapped, granting `member` (not `second`). */
async function keyedTeam() {
  const setup = await team();
  await setup.owner.caller.e2ee.bootstrapWorkspaceKeys({
    workspace: setup.workspace,
    ...(await setup.keys.next([setup.member.identity])),
  });
  return setup;
}

const randomKeyId = () => toBase64Url(randomBytes(16));

beforeAll(async () => {
  anonymous = appRouter.createCaller(await createTestContext());
});

describe("trust store", () => {
  test("a compare-and-set per user; stale versions conflict", async () => {
    const [alice, bob] = await Promise.all([signedIn(), signedIn()]);
    const envelope = toBase64Url(randomBytes(200));

    expect(await alice.caller.e2ee.getTrustStore()).toBeNull();
    await alice.caller.e2ee.saveTrustStore({ expectedVersion: null, version: 1, envelope });
    expect(await alice.caller.e2ee.getTrustStore()).toEqual({ version: 1, envelope });
    expect(await bob.caller.e2ee.getTrustStore()).toBeNull();

    // A second device that also saw "no store" loses.
    await expect(
      alice.caller.e2ee.saveTrustStore({ expectedVersion: null, version: 1, envelope }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      alice.caller.e2ee.saveTrustStore({ expectedVersion: 1, version: 3, envelope }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await alice.caller.e2ee.saveTrustStore({ expectedVersion: 1, version: 2, envelope });
    await expect(
      alice.caller.e2ee.saveTrustStore({ expectedVersion: 1, version: 2, envelope }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(anonymous.e2ee.getTrustStore()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("recovery wrapper", () => {
  test("replacing it needs the identity's signature over the current wrapper", async () => {
    const alice = await signedIn();
    const { identity } = alice;
    const wrapper = randomBytes(79);
    const statement = recoveryWrapperStatement({
      userId: alice.id,
      keyId: identity.keyId,
      wrapper,
      previousWrapperHash: await sha256(identity.recoveryWrapper),
    });
    const request = {
      keyId: identity.keyId,
      recoveryWrapper: toBase64Url(wrapper),
      signature: toBase64Url(await sign(identity.signingSeed, statement)),
    };

    const other = await signedIn();
    await expect(other.caller.e2ee.setRecoveryWrapper(request)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await alice.caller.e2ee.setRecoveryWrapper(request);
    expect(await alice.caller.e2ee.myKeyStatus()).toMatchObject({
      recoveryWrapperHash: toBase64Url(await sha256(wrapper)),
    });
    // A captured request cannot be replayed: it binds the wrapper it replaced.
    await expect(alice.caller.e2ee.setRecoveryWrapper(request)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });
});

describe("device recovery", () => {
  test("an offer is taken once, without a session; other users cannot take over a slot", async () => {
    const [alice, mallory] = await Promise.all([signedIn(), signedIn()]);
    const slotId = toBase64Url(randomBytes(32));
    const sealedAmk = toBase64Url(randomBytes(79));

    expect(await anonymous.e2ee.takeDeviceRecovery({ slotId })).toBeNull();
    await alice.caller.e2ee.offerDeviceRecovery({ slotId, sealedAmk });
    await alice.caller.e2ee.offerDeviceRecovery({ slotId, sealedAmk });
    await expect(
      mallory.caller.e2ee.offerDeviceRecovery({ slotId, sealedAmk: toBase64Url(randomBytes(79)) }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await anonymous.e2ee.takeDeviceRecovery({ slotId })).toEqual({ sealedAmk });
    expect(await anonymous.e2ee.takeDeviceRecovery({ slotId })).toBeNull();
    await expect(
      anonymous.e2ee.takeDeviceRecovery({ slotId: toBase64Url(randomBytes(16)) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(anonymous.e2ee.offerDeviceRecovery({ slotId, sealedAmk })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});

describe("identity directory", () => {
  test("only users sharing an active workspace resolve", async () => {
    const { owner, member, stranger } = await team();

    const keys = await member.caller.e2ee.identityKeys({ userIds: [owner.id, member.id] });
    expect(keys.map((key) => key?.keyId)).toEqual([owner.identity.keyId, member.identity.keyId]);
    await expect(member.caller.e2ee.identityKeys({ userIds: [stranger.id] })).rejects.toMatchObject(
      { code: "BAD_REQUEST" },
    );
    expect(await stranger.caller.e2ee.identityKeys({ userIds: [stranger.id] })).toHaveLength(1);

    expect(await owner.caller.e2ee.identityNames({ userIds: [member.id] })).toEqual([
      { userId: member.id, name: "Test User" },
    ]);
    await expect(stranger.caller.e2ee.identityNames({ userIds: [owner.id] })).rejects.toMatchObject(
      { code: "BAD_REQUEST" },
    );
  });

  test("retired keys resolve by key id; pending keys never do", async () => {
    const { owner, member } = await team();
    await db
      .update(e2eeIdentities)
      .set({ status: "retired" })
      .where(eq(e2eeIdentities.keyId, member.identity.keyId));
    const fresh = await createIdentity(db, member.id);
    const pending = await createIdentity(db, member.id, "pending");

    const found = await owner.caller.e2ee.identityKeysByKeyId({
      keyIds: [member.identity.keyId, fresh.keyId, pending.keyId, randomKeyId()],
    });
    expect(found.map((row) => row?.status ?? null)).toEqual(["retired", "active", null, null]);
  });
});

describe("workspace keys", () => {
  test("the owner bootstraps once; members read their grants; others are refused", async () => {
    const { owner, member, second, stranger, workspace, keys } = await team();
    const first = await keys.next([member.identity]);

    await expect(
      member.caller.e2ee.bootstrapWorkspaceKeys({ workspace, ...first }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      stranger.caller.e2ee.bootstrapWorkspaceKeys({ workspace, ...first }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await owner.caller.e2ee.bootstrapWorkspaceKeys({ workspace, ...first });
    await expect(
      owner.caller.e2ee.bootstrapWorkspaceKeys({ workspace, ...first }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const state = await member.caller.e2ee.workspaceKeyState({ workspace });
    expect(state).toMatchObject({ role: "member", ownerId: owner.id, keyEpoch: 1 });
    expect(state.epochs.map((epoch) => epoch.memberKeyId)).toEqual([first.epoch.memberKeyId]);
    expect(state.myGrants).toMatchObject([
      { epoch: 1, purpose: "member", recipientKeyId: member.identity.keyId },
    ]);
    expect(state.roster?.version).toBe(1);
    expect(state.members).toEqual([
      { userId: owner.id, role: "owner", keyId: owner.identity.keyId, grantedEpoch: 1 },
      { userId: member.id, role: "member", keyId: member.identity.keyId, grantedEpoch: 1 },
      { userId: second.id, role: "member", keyId: second.identity.keyId, grantedEpoch: null },
    ]);
    expect(state.invites).toEqual([]);
    expect(await owner.caller.workspaces.list()).toMatchObject([{ id: workspace, keyEpoch: 1 }]);
    await expect(stranger.caller.e2ee.workspaceKeyState({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("forged, misdirected or uncovered key material is refused atomically", async () => {
    const { owner, member, stranger, workspace, keys } = await team();
    const input = await keys.next([member.identity]);
    const refuse = (body: typeof input) =>
      expect(
        owner.caller.e2ee.bootstrapWorkspaceKeys({ workspace, ...body }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // A grant signature over other sealed bytes.
    await refuse({
      ...input,
      grants: input.grants.map((grant, index) =>
        index === 2 ? { ...grant, sealed: fakeSealedKey() } : grant,
      ),
    });
    // A grant to someone outside the workspace.
    await refuse({
      ...input,
      grants: [
        ...input.grants,
        await signedGrant({
          workspaceId: workspace,
          epoch: 1,
          purpose: "member",
          granter: owner.identity,
          recipient: stranger.identity,
        }),
      ],
    });
    // No owner coverage of the owner key.
    await refuse({ ...input, grants: input.grants.filter((grant) => grant.purpose !== "owner") });
    // A roster listing a Worker that is not an active Worker with published keys.
    keys.rosterVersion = 0;
    await refuse({ ...input, roster: await keys.roster([member.identity], { workers: [{}] }) });

    const [row] = await db
      .select({ keyEpoch: workspaces.keyEpoch })
      .from(workspaces)
      .where(eq(workspaces.id, workspace));
    expect(row?.keyEpoch).toBeNull();
  });

  test("rosters only move forward and list current members with active keys", async () => {
    const { owner, member, second, stranger, workspace, keys } = await keyedTeam();

    await owner.caller.e2ee.publishRoster({
      workspace,
      roster: await keys.roster([member.identity, second.identity]),
    });
    const stale = await keys.roster([member.identity]);
    keys.rosterVersion -= 2;
    await expect(
      owner.caller.e2ee.publishRoster({ workspace, roster: await keys.roster([member.identity]) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    keys.rosterVersion += 1;
    await owner.caller.e2ee.publishRoster({ workspace, roster: stale });

    await expect(
      owner.caller.e2ee.publishRoster({
        workspace,
        roster: await keys.roster([member.identity, stranger.identity]),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      member.caller.e2ee.publishRoster({ workspace, roster: await keys.roster([]) }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("members re-grant only epochs they hold to identities the roster lists", async () => {
    const { owner, member, second, workspace, keys } = await keyedTeam();
    const regrant = () =>
      signedGrant({
        workspaceId: workspace,
        epoch: 1,
        purpose: "member",
        granter: member.identity,
        recipient: second.identity,
      });

    // `second` is not listed yet.
    await expect(
      member.caller.e2ee.addGrants({ workspace, grants: [await regrant()] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await owner.caller.e2ee.publishRoster({
      workspace,
      roster: await keys.roster([member.identity, second.identity]),
    });
    await member.caller.e2ee.addGrants({ workspace, grants: [await regrant()] });
    // `second` cannot re-grant to themselves, nor grant without holding the epoch.
    await expect(
      second.caller.e2ee.addGrants({
        workspace,
        grants: [
          await signedGrant({
            workspaceId: workspace,
            epoch: 1,
            purpose: "owner",
            granter: second.identity,
            recipient: second.identity,
          }),
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // A member re-grant does not count as owner-endorsed.
    const state = await owner.caller.e2ee.workspaceKeyState({ workspace });
    expect(state.members.find((row) => row.userId === second.id)?.grantedEpoch).toBeNull();
  });

  test("key requests are idempotent and resolved by the owner's grant", async () => {
    const { owner, member, second, workspace } = await keyedTeam();

    await second.caller.e2ee.requestKeys({ workspace, keyId: second.identity.keyId });
    await second.caller.e2ee.requestKeys({ workspace, keyId: second.identity.keyId });
    // Already granted: nothing to ask.
    await member.caller.e2ee.requestKeys({ workspace, keyId: member.identity.keyId });
    await expect(
      second.caller.e2ee.requestKeys({ workspace, keyId: randomKeyId() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const { joinRequests } = await owner.caller.e2ee.workspaceKeyState({ workspace });
    expect(joinRequests).toMatchObject([{ userId: second.id, source: "request" }]);
    // Members do not see requests of users the roster does not list.
    expect((await member.caller.e2ee.workspaceKeyState({ workspace })).joinRequests).toEqual([]);

    // A member cannot dismiss it; the owner's grant resolves it.
    await member.caller.e2ee.dismissJoinRequest({ requestId: joinRequests[0]!.id });
    await owner.caller.e2ee.addGrants({
      workspace,
      grants: [
        await signedGrant({
          workspaceId: workspace,
          epoch: 1,
          purpose: "member",
          granter: owner.identity,
          recipient: second.identity,
        }),
      ],
    });
    const requests = await db
      .select()
      .from(e2eeJoinRequests)
      .where(eq(e2eeJoinRequests.workspaceId, workspace));
    expect(requests).toEqual([]);
  });

  test("invites are single use and only for the invited member", async () => {
    const { owner, member, second, workspace } = await keyedTeam();
    const inviteId = randomKeyId();
    const invite = {
      workspace,
      inviteId,
      invitedUserId: second.id,
      epoch: 1,
      sealed: toBase64Url(randomBytes(300)),
      ownerSecret: toBase64Url(randomBytes(200)),
    };

    await expect(member.caller.e2ee.createInvite(invite)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(owner.caller.e2ee.createInvite({ ...invite, epoch: 2 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await owner.caller.e2ee.createInvite(invite);
    expect((await owner.caller.e2ee.workspaceKeyState({ workspace })).invites).toMatchObject([
      { inviteId, invitedUserId: second.id },
    ]);
    expect(await member.caller.e2ee.getInvite({ inviteId })).toBeNull();
    expect(await second.caller.e2ee.getInvite({ inviteId })).toMatchObject({
      workspace,
      epoch: 1,
      ownerId: owner.id,
      sealed: invite.sealed,
    });

    const accept = async () =>
      second.caller.e2ee.acceptInvite({
        inviteId,
        keyId: second.identity.keyId,
        mac: toBase64Url(randomBytes(32)),
        selfGrant: await signedGrant({
          workspaceId: workspace,
          epoch: 1,
          purpose: "member",
          granter: second.identity,
          recipient: second.identity,
        }),
      });
    await accept();
    await expect(accept()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await second.caller.e2ee.getInvite({ inviteId })).toBeNull();

    const state = await owner.caller.e2ee.workspaceKeyState({ workspace });
    expect(state.invites).toEqual([]);
    expect(state.joinRequests).toMatchObject([
      { userId: second.id, source: "invite", sourceId: inviteId, epoch: 1 },
    ]);
    // The self-grant is stored but not owner-endorsed.
    expect(state.members.find((row) => row.userId === second.id)?.grantedEpoch).toBeNull();
    expect(
      await db
        .select({ granter: e2eeWorkspaceGrants.granterUserId })
        .from(e2eeWorkspaceGrants)
        .where(
          and(
            eq(e2eeWorkspaceGrants.workspaceId, workspace),
            eq(e2eeWorkspaceGrants.userId, second.id),
          ),
        ),
    ).toEqual([{ granter: second.id }]);
  });

  test("the key phrase is owner-set and joins like an invite", async () => {
    const { owner, member, second, workspace } = await keyedTeam();
    const phrase = {
      workspace,
      epoch: 1,
      phraseId: randomKeyId(),
      wrapper: toBase64Url(randomBytes(120)),
      ownerSecret: toBase64Url(randomBytes(120)),
    };
    await expect(member.caller.e2ee.setPhrase(phrase)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await owner.caller.e2ee.setPhrase(phrase);
    expect((await second.caller.e2ee.workspaceKeyState({ workspace })).phrase).toEqual({
      epoch: 1,
      phraseId: phrase.phraseId,
      wrapper: phrase.wrapper,
    });

    await second.caller.e2ee.acceptPhrase({
      workspace,
      keyId: second.identity.keyId,
      mac: toBase64Url(randomBytes(32)),
      selfGrant: await signedGrant({
        workspaceId: workspace,
        epoch: 1,
        purpose: "member",
        granter: second.identity,
        recipient: second.identity,
      }),
    });
    expect((await owner.caller.e2ee.workspaceKeyState({ workspace })).joinRequests).toMatchObject([
      { userId: second.id, source: "phrase", sourceId: phrase.phraseId },
    ]);

    await owner.caller.e2ee.removePhrase({ workspace });
    expect((await second.caller.e2ee.workspaceKeyState({ workspace })).phrase).toBeNull();
  });

  test("removing a member from a keyed workspace rotates keys in the same transaction", async () => {
    const { owner, member, second, workspace, keys } = await keyedTeam();
    await owner.caller.e2ee.createInvite({
      workspace,
      inviteId: randomKeyId(),
      invitedUserId: second.id,
      epoch: 1,
      sealed: toBase64Url(randomBytes(300)),
      ownerSecret: toBase64Url(randomBytes(200)),
    });

    // A rotation whose roster still lists the removed member rolls everything back.
    const listingRemoved = await keys.next([member.identity, second.identity]);
    await expect(
      owner.caller.workspaces.removeMember({
        workspace,
        userId: member.id,
        rotation: listingRemoved,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await member.caller.workspaces.list()).toMatchObject([{ id: workspace }]);

    keys.epoch -= 1;
    keys.epochs.pop();
    keys.rosterVersion -= 1;
    await owner.caller.workspaces.removeMember({
      workspace,
      userId: member.id,
      rotation: await keys.next([second.identity]),
    });
    expect(await member.caller.workspaces.list()).toEqual([]);
    const state = await owner.caller.e2ee.workspaceKeyState({ workspace });
    expect(state.keyEpoch).toBe(2);
    expect(state.epochs.map((epoch) => epoch.epoch)).toEqual([1, 2]);
    expect(state.invites).toEqual([]);
    expect(state.members.map((row) => [row.userId, row.grantedEpoch])).toEqual([
      [owner.id, 2],
      [second.id, 2],
    ]);
  });

  test("rotation keeps old epochs readable through the archived-epoch page", async () => {
    const { owner, member, workspace, keys } = await keyedTeam();
    await owner.caller.e2ee.rotateWorkspaceEpoch({
      workspace,
      ...(await keys.next([member.identity])),
    });
    await expect(
      member.caller.e2ee.rotateWorkspaceEpoch({ workspace, ...(await keys.next([])) }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const page = await member.caller.e2ee.workspaceArchivedEpochs({
      workspace,
      fromEpoch: 1,
      toEpoch: 2,
    });
    expect(page.prefixHash).toBeNull();
    expect(page.epochs.map((epoch) => epoch.epoch)).toEqual([1, 2]);
    expect(page.myGrants.map((grant) => grant.epoch)).toEqual([1, 2]);
    await expect(
      member.caller.e2ee.workspaceArchivedEpochs({ workspace, fromEpoch: 1, toEpoch: 3 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("sealed names must name the current epoch's member key", async () => {
    const { owner, workspace, keys } = await keyedTeam();
    const name = await sealName({
      table: "workspaces",
      record: workspace,
      workspace,
      epoch: 1,
      name: "Lab",
    });
    await expect(
      owner.caller.workspaces.setName({ workspace, name, expected: null }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await owner.caller.workspaces.setName({
      workspace,
      name: { ...name, keyId: keys.memberKeys.get(1)! },
      expected: null,
    });
  });
});
