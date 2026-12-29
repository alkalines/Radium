import { beforeAll, describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { asc, eq } from "drizzle-orm";
import {
  createCapsule,
  encodeCapsule,
  randomBytes,
  sealWithCapsule,
  toBase64Url,
  utf8,
} from "radium-crypto";

import { chatMembers, chats, chatMessages } from "platform/db/schema/chats";
import { e2eeLegacyCustody } from "platform/db/schema/e2ee";
import { drainJobs } from "platform/jobs/drain";
import { defineJob } from "platform/jobs/registry";
import type { Ports } from "platform/ports/types";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import {
  WORKSPACE_MEMBER_REMOVED_JOB,
  workspaceMemberRemovedPayloadSchema,
} from "platform/workspaces/members";
import { createTestContext, getTestServices } from "../test/auth";
import {
  type ChatTestUser,
  createKeyedChat as createChat,
  keyedTeam as team,
  TestChatKeys,
} from "../test/chats";
import { appRouter } from "../trpc/router";
import { authorizeChat } from "chatroom/chats/access";
import { acquireGeneration, reapGenerations } from "chatroom/chats/generation";
import { currentChatPublicKey, lockChat } from "chatroom/chats/keys";
import { createMemberRemovedHandler } from "chatroom/chats/member-removal";
import { saveSealedMessages } from "chatroom/chats/messages";
import { finishTurn } from "chatroom/chats/turn";

type Caller = ChatTestUser["caller"];

let ports: Ports;
let anonymous: Caller;

beforeAll(async () => {
  ports = (await getTestServices()).ports;
  // The chatroom member-removal handler over the test ports (production wires the same
  // factory over the process ports in `jobs/handlers.ts`).
  defineJob(
    WORKSPACE_MEMBER_REMOVED_JOB,
    workspaceMemberRemovedPayloadSchema,
    createMemberRemovedHandler(async () => ports.db),
  );
  anonymous = appRouter.createCaller(await createTestContext());
});

describe("visibility", () => {
  test("a personal chat is visible to its creator only, never the workspace owner", async () => {
    const setup = await team();
    const { owner, member, stranger, workspace } = setup;
    const { id } = await createChat(setup, member, "personal");

    expect(await member.caller.chats.get({ chatId: id })).toMatchObject({
      id,
      scope: "personal",
      keyEpoch: 2,
      canManage: true,
    });
    for (const caller of [owner.caller, stranger.caller]) {
      await expect(caller.chats.get({ chatId: id })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(caller.chats.messages({ chatId: id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(caller.e2ee.chatKeys({ chatId: id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    }
    await expect(anonymous.chats.get({ chatId: id })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect((await owner.caller.chats.list({ workspace })).page).toEqual([]);
    expect((await member.caller.chats.list({ workspace })).page.map((row) => row.id)).toEqual([id]);
  });

  test("a shared chat reaches picked members only; a workspace chat everyone", async () => {
    const setup = await team();
    const { owner, member, other, workspace } = setup;
    const shared = await createChat(setup, member, "shared", [other]);
    const everyone = await createChat(setup, member, "workspace");

    expect((await other.caller.chats.get({ chatId: shared.id })).canManage).toBe(false);
    await expect(owner.caller.chats.get({ chatId: shared.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect((await owner.caller.chats.get({ chatId: everyone.id })).canManage).toBe(true);
    expect((await owner.caller.chats.list({ workspace })).page.map((row) => row.id)).toEqual([
      everyone.id,
    ]);
    expect(
      new Set((await other.caller.chats.list({ workspace })).page.map((row) => row.id)),
    ).toEqual(new Set([shared.id, everyone.id]));
  });

  test("chat keys return only the caller's own identity wraps and workspace wraps", async () => {
    const setup = await team();
    const { member, other } = setup;
    const shared = await createChat(setup, member, "shared", [other]);

    const keys = await other.caller.e2ee.chatKeys({ chatId: shared.id });
    expect(keys.epochs.map((row) => row.epoch)).toEqual([1, 2]);
    expect(keys.members).toEqual([other.id]);
    expect(new Set(keys.wraps.map((wrap) => wrap.userId))).toEqual(new Set([other.id]));
    expect((await other.caller.e2ee.chatKeys({ chatId: shared.id, epoch: 1 })).epochs).toHaveLength(
      1,
    );
  });
});

describe("creation", () => {
  test("wraps must cover exactly the audience; workspace chats need the workspace key", async () => {
    const setup = await team();
    const { member, other, stranger, workspace } = setup;
    const keys = new TestChatKeys(workspace, member.identity);

    // Missing the creator's own wrap.
    await expect(
      member.caller.chats.create({
        workspace,
        scope: "personal",
        keys: await keys.setup({ identities: [] }),
        sealedQueue: keys.box(1),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A wrap to someone outside the audience.
    await expect(
      member.caller.chats.create({
        workspace,
        scope: "personal",
        keys: await new TestChatKeys(workspace, member.identity).setup({
          identities: [member.identity, other.identity],
        }),
        sealedQueue: keys.box(1),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Picking a non-member.
    await expect(
      member.caller.chats.create({
        workspace,
        scope: "shared",
        members: [stranger.id],
        keys: await new TestChatKeys(workspace, member.identity).setup({
          identities: [member.identity, stranger.identity],
        }),
        sealedQueue: keys.box(1),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Workspace scope with identity wraps only.
    await expect(
      member.caller.chats.create({
        workspace,
        scope: "workspace",
        keys: await new TestChatKeys(workspace, member.identity).setup({
          identities: [member.identity],
        }),
        sealedQueue: keys.box(1),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await member.caller.chats.list({ workspace })).page).toEqual([]);
    await expect(
      stranger.caller.chats.create({
        workspace,
        scope: "personal",
        keys: await new TestChatKeys(workspace, stranger.identity).setup({
          identities: [stranger.identity],
        }),
        sealedQueue: keys.box(1),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("forks store resealed history under their capsules", async () => {
    const setup = await team();
    const { member, workspace } = setup;
    const keys = new TestChatKeys(workspace, member.identity);
    const capsuleId = toBase64Url(randomBytes(16));
    // A capsule whose embedded id differs from the declared one is refused.
    await expect(
      member.caller.chats.fork({
        workspace,
        scope: "personal",
        keys: await keys.setup({ identities: [member.identity] }),
        capsules: [{ capsuleId, chatEpoch: 1, capsule: toBase64Url(randomBytes(1120)) }],
        messages: [],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("management", () => {
  test("rename, pin, project and delete need a manager", async () => {
    const setup = await team();
    const { owner, member, other, workspace } = setup;
    const chat = await createChat(setup, member, "workspace");

    const title = chat.keys.box(2);
    await expect(
      other.caller.chats.rename({ chatId: chat.id, sealedTitle: title }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A title sealed to an older epoch is refused.
    await expect(
      member.caller.chats.rename({ chatId: chat.id, sealedTitle: chat.keys.box(1) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await member.caller.chats.rename({ chatId: chat.id, sealedTitle: title });
    expect((await other.caller.chats.get({ chatId: chat.id })).sealedTitle).toEqual(title);

    await owner.caller.chats.setPinned({ chatId: chat.id, pinned: true });
    expect((await other.caller.chats.listPinned({ workspace })).map((row) => row.id)).toEqual([
      chat.id,
    ]);
    expect((await other.caller.chats.list({ workspace })).page).toEqual([]);

    const { id: project } = await owner.caller.projects.create({ workspace });
    await member.caller.chats.setProject({ chatId: chat.id, project });
    expect(
      (await other.caller.chats.listPinned({ workspace, project })).map((row) => row.id),
    ).toEqual([chat.id]);
    expect(await other.caller.chats.listPinned({ workspace, project: null })).toEqual([]);

    await expect(other.caller.chats.delete({ chatId: chat.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await owner.caller.chats.delete({ chatId: chat.id });
    await expect(member.caller.chats.get({ chatId: chat.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("only managers change the reply format; null follows the workspace default again", async () => {
    const setup = await team();
    const { member, other } = setup;
    const chat = await createChat(setup, member, "workspace");
    expect((await other.caller.chats.get({ chatId: chat.id })).responseFormat).toBeNull();

    await expect(
      other.caller.chats.setResponseFormat({ chatId: chat.id, responseFormat: "markdown" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await member.caller.chats.setResponseFormat({ chatId: chat.id, responseFormat: "markdown" });
    expect((await other.caller.chats.get({ chatId: chat.id })).responseFormat).toBe("markdown");

    await member.caller.chats.setResponseFormat({ chatId: chat.id, responseFormat: null });
    expect((await other.caller.chats.get({ chatId: chat.id })).responseFormat).toBeNull();
  });

  test("lists page by last interaction with a keyset cursor", async () => {
    const setup = await team();
    const { member, workspace } = setup;
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      ids.push((await createChat(setup, member, "personal")).id);
      await ports.db
        .update(chats)
        .set({ lastInteractionAt: new Date(Date.UTC(2026, 0, 1 + index)) })
        .where(eq(chats.id, ids.at(-1)!));
    }
    const [oldest, middle, newest] = ids;
    const first = await member.caller.chats.list({ workspace, limit: 2 });
    expect(first.page.map((row) => row.id)).toEqual([newest!, middle!]);
    const second = await member.caller.chats.list({
      workspace,
      limit: 2,
      cursor: first.continueCursor,
    });
    expect(second.page.map((row) => row.id)).toEqual([oldest!]);
    expect(second.continueCursor).toBeNull();
  });

  test("archiving a workspace that holds chats is refused", async () => {
    const setup = await team();
    const { owner, member, workspace } = setup;
    await owner.caller.workspaces.create();
    await createChat(setup, member, "personal");
    await expect(owner.caller.workspaces.archive({ workspace })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });
});

describe("chat keys", () => {
  test("only the creator, or anyone while the key is stale, rotates a bound chat", async () => {
    const setup = await team();
    const { member, other } = setup;
    const chat = await createChat(setup, member, "workspace");

    await expect(
      other.caller.e2ee.rotateChatKey({
        chatId: chat.id,
        ...(await chat.keys.rotate(chat.binding, chat.targets, other.identity)),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    chat.keys.epoch -= 1;
    await member.caller.e2ee.rotateChatKey({
      chatId: chat.id,
      ...(await chat.keys.rotate(chat.binding, chat.targets)),
    });
    expect((await other.caller.chats.get({ chatId: chat.id })).keyEpoch).toBe(3);
  });

  test("the current key is sealable only while bound, unstale and pinned exactly", async () => {
    const setup = await team();
    const { member } = setup;
    const chat = await createChat(setup, member, "personal");
    const access = await authorizeChat(ports.db, chat.id, member.id);
    expect(access).not.toBeNull();
    const pinned = {
      userId: member.id,
      e2eeId: chat.keys.e2eeId,
      epoch: 2,
      publicKey: chat.keys.publicKeys.get(2)!,
    };
    expect(
      await currentChatPublicKey(ports.db, access!.chat, access!.workspace, pinned),
    ).toMatchObject({
      epoch: 2,
    });
    expect(
      await currentChatPublicKey(ports.db, access!.chat, access!.workspace, {
        ...pinned,
        publicKey: chat.keys.publicKeys.get(1)!,
      }),
    ).toBeNull();
    expect(
      await currentChatPublicKey(
        ports.db,
        { ...access!.chat, rekey: true },
        access!.workspace,
        pinned,
      ),
    ).toBeNull();
  });

  test("widening scope rotates and wraps history to the added readers", async () => {
    const setup = await team();
    const { member, other, owner } = setup;
    const chat = await createChat(setup, member, "personal");

    // An audience change without a rotation is refused.
    await expect(
      member.caller.chats.setScope({ chatId: chat.id, scope: "shared", members: [other.id] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const binding = { ...chat.binding, scope: "shared" as const, members: [other.id] };
    const targets = { identities: [member.identity, other.identity] };
    const rotate = await chat.keys.rotate(binding, targets);
    const history = chat.keys
      .wrapsForAll({ identities: [other.identity] })
      .filter((wrap) => wrap.chatEpoch < rotate.epoch.epoch);
    await expect(
      other.caller.chats.setScope({
        chatId: chat.id,
        scope: "shared",
        members: [other.id],
        keys: { rotate: rotate.epoch, wraps: [...rotate.wraps, ...history] },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await member.caller.chats.setScope({
      chatId: chat.id,
      scope: "shared",
      members: [other.id],
      keys: { rotate: rotate.epoch, wraps: [...rotate.wraps, ...history] },
    });
    const keys = await other.caller.e2ee.chatKeys({ chatId: chat.id });
    expect(keys.wraps.map((wrap) => wrap.chatEpoch).sort()).toEqual([1, 2, 3]);
    await expect(owner.caller.chats.get({ chatId: chat.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("removing a member drops their shared chats and flags them for rekey", async () => {
    const setup = await team();
    const { owner, member, other, workspace, workspaceKeys } = setup;
    const picked = await createChat(setup, member, "shared", [other]);
    const created = await createChat(setup, other, "shared", [member]);

    await owner.caller.workspaces.removeMember({
      workspace,
      userId: other.id,
      rotation: await workspaceKeys.next([member.identity]),
    });
    // The chatroom reaction is an outbox job (`workspace.member-removed`), not part of the
    // removal transaction; drain it the way the job worker would after commit.
    while (await drainJobs(ports.db)) {}
    const rows = await ports.db.select().from(chatMembers).where(eq(chatMembers.chatId, picked.id));
    expect(rows).toEqual([]);
    expect((await member.caller.chats.get({ chatId: picked.id })).rekey).toBe(true);
    expect((await member.caller.chats.get({ chatId: created.id })).rekey).toBe(true);
    await expect(other.caller.chats.get({ chatId: picked.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("a departed signer's key still resolves for readers of the chat epoch it signed", async () => {
    const setup = await team();
    const { owner, member, other, workspace, workspaceKeys } = setup;
    const chat = await createChat(setup, other, "workspace");
    await owner.caller.workspaces.removeMember({
      workspace,
      userId: other.id,
      rotation: await workspaceKeys.next([member.identity]),
    });

    await expect(
      member.caller.e2ee.identityKeysByKeyId({ keyIds: [other.identity.keyId] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await member.caller.e2ee.identityKeysByKeyId({
        keyIds: [other.identity.keyId],
        chatEpoch: { chatId: chat.id, epoch: 2 },
      }),
    ).toMatchObject([{ userId: other.id, status: "active" }]);
  });
});

describe("generations", () => {
  test("one generation per chat; stop is for its sender or a manager", async () => {
    const setup = await team();
    const { owner, member, other } = setup;
    const chat = await createChat(setup, member, "workspace");

    const lease = { streamId: "stream-a", userId: other.id };
    const running = await acquireGeneration(ports, chat.id, lease);
    expect(running).not.toBeNull();
    expect(
      await acquireGeneration(ports, chat.id, { streamId: "b", userId: member.id }),
    ).toBeNull();

    // `member` created the workspace chat and manages it; `owner` manages it too.
    const aborted = new Promise((resolve) =>
      running!.signal.addEventListener("abort", resolve, { once: true }),
    );
    await member.caller.chats.stop({ chatId: chat.id });
    await aborted;
    await running!.release();

    const again = await acquireGeneration(ports, chat.id, { streamId: "c", userId: owner.id });
    expect(again).not.toBeNull();
    await expect(other.caller.chats.stop({ chatId: chat.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await again!.release();
  });

  test("the reaper interrupts chats whose generation lease lapsed", async () => {
    const setup = await team();
    const { member } = setup;
    const dead = await createChat(setup, member, "personal");
    const live = await createChat(setup, member, "personal");
    await ports.db.update(chats).set({ activeStreamId: "gone" }).where(eq(chats.id, dead.id));
    await ports.db.update(chats).set({ activeStreamId: "alive" }).where(eq(chats.id, live.id));
    const generation = await acquireGeneration(ports, live.id, {
      streamId: "alive",
      userId: member.id,
    });

    const reaped = await reapGenerations(ports.db, ports.kv);
    expect(reaped.map((chat) => chat.id)).toContain(dead.id);
    expect(reaped.map((chat) => chat.id)).not.toContain(live.id);
    expect(await member.caller.chats.get({ chatId: dead.id })).toMatchObject({
      activeStream: false,
      interruption: "interrupted",
    });
    expect((await member.caller.chats.get({ chatId: live.id })).activeStream).toBe(true);
    await generation!.release();
  });

  test("a superseded turn does not overwrite the newer turn's sealed history", async () => {
    const setup = await team();
    const { member, workspace } = setup;
    const chat = await createChat(setup, member, "personal");
    const access = await authorizeChat(ports.db, chat.id, member.id);
    const loadedWorkspace = await loadWorkspaceAccess(ports.db, { workspace, userId: member.id });
    expect(access).not.toBeNull();
    expect(loadedWorkspace).not.toBeNull();
    const pinned = {
      userId: member.id,
      e2eeId: chat.keys.e2eeId,
      epoch: 2,
      publicKey: chat.keys.publicKeys.get(2)!,
    };
    const key = await currentChatPublicKey(ports.db, access!.chat, access!.workspace, pinned);
    expect(key).not.toBeNull();
    const sealing = { workspace, e2eeId: chat.keys.e2eeId, ...key! };

    // The newer turn already saved its history and cleared its own stream when it ended.
    const newerMessages: UIMessage[] = [
      { id: "newer-user", role: "user", parts: [{ type: "text", text: "newer question" }] },
      { id: "newer-reply", role: "assistant", parts: [{ type: "text", text: "newer reply" }] },
    ];
    await ports.db.transaction(async (tx) => {
      await lockChat(tx, chat.id);
      await saveSealedMessages(tx, chat.id, sealing, { messages: newerMessages });
      await tx
        .update(chats)
        .set({ activeStreamId: null, interruption: null })
        .where(eq(chats.id, chat.id));
    });

    // The stale producer (its lease lapsed while it stalled) now finishes with its own
    // snapshot; it must save nothing and leave the newer turn's state untouched.
    const deps = (await getTestServices()).chatroom.deps;
    const saved = await finishTurn(deps, {
      chatId: chat.id,
      workspace: loadedWorkspace!,
      userId: member.id,
      streamId: "stream-a",
      pinned,
      heads: new Map(),
      messages: [
        { id: "stale-user", role: "user", parts: [{ type: "text", text: "stale question" }] },
        { id: "stale-reply", role: "assistant", parts: [{ type: "text", text: "stale reply" }] },
      ],
      responseMessageId: "stale-reply",
      interruption: "interrupted",
      title: null,
    });
    expect(saved).toBe(false);

    const rows = await ports.db
      .select({ messageId: chatMessages.messageId, position: chatMessages.position })
      .from(chatMessages)
      .where(eq(chatMessages.chatId, chat.id))
      .orderBy(asc(chatMessages.position));
    expect(rows).toEqual([
      { messageId: "newer-user", position: 0 },
      { messageId: "newer-reply", position: 1 },
    ]);
    expect(await member.caller.chats.get({ chatId: chat.id })).toMatchObject({
      activeStream: false,
      interruption: null,
    });
  });
});

describe("legacy conversion", () => {
  test("sidecars list, convert appends once, drop removes", async () => {
    const setup = await team();
    const { member, stranger, workspace } = setup;
    const { id, keys } = await createChat(setup, member, "personal");
    const sidecarId = toBase64Url(randomBytes(16));
    await ports.db.insert(e2eeLegacyCustody).values({
      id: sidecarId,
      workspaceId: workspace,
      chatId: id,
      userId: member.id,
      tableName: "chat_messages",
      recordId: "legacy-row-1",
      kind: "chat",
      keyId: "legacy-key-1",
      epoch: 1,
      box: Buffer.from([1, 2, 3]),
    });

    const listed = await member.caller.chats.legacyCustody({ chatId: id });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: sidecarId, kind: "chat", recordId: "legacy-row-1" });
    await expect(stranger.caller.chats.legacyCustody({ chatId: id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const publicKey = keys.publicKeys.get(2) as Uint8Array;
    const { capsule, capsuleKey } = await createCapsule({
      recipientPublicKey: publicKey,
      aad: {
        workspace,
        table: "e2ee_capsules",
        parent: keys.e2eeId,
        record: "2",
        field: "capsule",
      },
    });
    const capsuleId = toBase64Url(capsule.capsuleId);
    const message = { id: "legacy-msg-1", role: "user", parts: [{ type: "text", text: "old" }] };
    const envelope = await sealWithCapsule({
      capsuleKey,
      capsuleId: capsule.capsuleId,
      plaintext: utf8(JSON.stringify(message)),
      aad: {
        workspace,
        table: "chat_messages",
        parent: keys.e2eeId,
        record: "legacy-msg-1",
        field: "message",
      },
      pad: "content",
    });
    capsuleKey.fill(0);
    const input = {
      chatId: id,
      capsule: { capsuleId, chatEpoch: 2, capsule: toBase64Url(encodeCapsule(capsule)) },
      messages: [{ messageId: "legacy-msg-1", envelope: toBase64Url(envelope) }],
    };
    await member.caller.chats.convertLegacyMessages(input);
    // A retry cannot duplicate the message id.
    await member.caller.chats.convertLegacyMessages(input);
    const rows = await ports.db.select().from(chatMessages).where(eq(chatMessages.chatId, id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ messageId: "legacy-msg-1", position: 0, revision: 1 });

    await member.caller.chats.dropLegacyCustody({ chatId: id, sidecarId });
    expect(await member.caller.chats.legacyCustody({ chatId: id })).toEqual([]);
  });
});
