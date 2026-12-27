import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { dashboardRevisions, dashboards } from "platform/db/schema/dashboards";
import type { Ports } from "platform/ports/types";
import { createMemberRemovedHandler } from "chatroom/chats/member-removal";
import { dashboardPermission } from "chatroom/dashboards/permissions";
import { createTestContext, getTestServices } from "../test/auth";
import { type ChatTestUser, createKeyedChat, type KeyedTeam, keyedTeam } from "../test/chats";
import { junkBox, TestDashboard } from "../test/dashboards";
import { appRouter } from "../trpc/router";

let ports: Ports;

beforeAll(async () => {
  ports = (await getTestServices()).ports;
});

const personal = { scope: "personal" as const, members: [] };
const workspaceWide = { scope: "workspace" as const, members: [] };

async function save(
  setup: KeyedTeam,
  creator: ChatTestUser,
  audience: TestDashboard["audience"] = personal,
) {
  const chat = await createKeyedChat(setup, creator, "personal");
  const dashboard = await new TestDashboard(setup, creator, audience).create(chat.id);
  return { chat, dashboard };
}

const listed = async (user: ChatTestUser, workspace: string) =>
  (await user.caller.dashboards.list({ workspace })).map((row) => row.id);

/** What the page can tell someone who may not open the dashboard: the same as for a made-up id. */
async function expectHidden(user: ChatTestUser, id: string) {
  const refusal = async (dashboard: string) =>
    user.caller.dashboards.get({ dashboard }).then(
      () => null,
      (error: { code: string; message: string }) => ({ code: error.code, message: error.message }),
    );
  expect(await refusal(id)).toEqual({ code: "NOT_FOUND", message: "Dashboard not found." });
  expect(await refusal(id)).toEqual(await refusal("no-such-dashboard"));
  await expect(user.caller.dashboards.keys({ dashboard: id })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
}

describe("saving", () => {
  test("a saved draft is its creator's, and the server stores only what it cannot read", async () => {
    const setup = await keyedTeam();
    const { chat, dashboard } = await save(setup, setup.member);
    const view = await setup.member.caller.dashboards.get({ dashboard: dashboard.id });
    expect(view).toMatchObject({
      scope: "personal",
      creator: { id: setup.member.id },
      canManage: true,
      isCreator: true,
      revision: 1,
      draft: dashboard.draftId,
    });
    expect(await dashboard.open(view.content!)).toEqual({
      title: "Sales",
      program: 'root = Text("1")',
    });
    const [row] = await ports.db
      .select()
      .from(dashboardRevisions)
      .where(eq(dashboardRevisions.dashboardId, dashboard.id));
    expect(Buffer.from(row!.sealedTitle).includes("Sales")).toBe(false);
    expect(Buffer.from(row!.sealedProgram).includes("root")).toBe(false);
    // Saving allows no model anywhere, not even in the chat that drafted it.
    expect(await setup.member.caller.dashboards.alwaysAllowed({ chatId: chat.id })).toEqual([]);
  });

  test("saving the same draft again opens the existing dashboard; another person gets their own", async () => {
    const setup = await keyedTeam();
    const { member, other, workspace } = setup;
    const chat = await createKeyedChat(setup, member, "workspace");
    const first = await new TestDashboard(setup, member, personal).create(chat.id);

    const retry = new TestDashboard(setup, member, personal);
    const again = { ...(await retry.createInput(chat.id)), draftId: first.draftId };
    expect(await member.caller.dashboards.create(again)).toEqual({ id: first.id, created: false });
    expect(await listed(member, workspace)).toEqual([first.id]);

    const copy = new TestDashboard(setup, other, personal);
    const theirs = { ...(await copy.createInput(chat.id)), draftId: first.draftId };
    expect(await other.caller.dashboards.create(theirs)).toEqual({ id: copy.id, created: true });
  });

  test("a chat the person cannot open, an unbound key and a taken id are refused", async () => {
    const setup = await keyedTeam();
    const { member, other, workspace } = setup;
    const { chat, dashboard } = await save(setup, member);

    const foreign = await new TestDashboard(setup, other, personal).createInput(chat.id);
    await expect(other.caller.dashboards.create(foreign)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const own = await createKeyedChat(setup, other, "personal");
    const input = await new TestDashboard(setup, other, personal).createInput(own.id);
    const { bindingSignature: _, ...unbound } = input.keys.epoch;
    for (const bad of [
      { ...input, keys: { ...input.keys, epoch: unbound } },
      // Bound to its own id, so another dashboard's key cannot be replayed onto it.
      { ...input, id: "another-id" },
      { ...input, id: dashboard.id },
      // Bound to a personal audience.
      { ...input, scope: "workspace" as const },
    ]) {
      await expect(other.caller.dashboards.create(bad)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    expect(await listed(other, workspace)).toEqual([]);
  });
});

describe("audience", () => {
  test("each audience reaches exactly its people, and a personal one is hidden from the owner", async () => {
    const setup = await keyedTeam();
    const { owner, member, other, stranger, workspace } = setup;
    const mine = (await save(setup, member)).dashboard;
    const shared = (await save(setup, member, { scope: "shared", members: [other] })).dashboard;
    const everyone = (await save(setup, member, workspaceWide)).dashboard;

    expect(await listed(member, workspace)).toEqual([everyone.id, shared.id, mine.id]);
    expect(await listed(other, workspace)).toEqual([everyone.id, shared.id]);
    expect(await listed(owner, workspace)).toEqual([everyone.id]);
    expect((await owner.caller.dashboards.managed({ workspace })).map((row) => row.id)).toEqual([
      everyone.id,
    ]);
    expect(await other.caller.dashboards.managed({ workspace })).toEqual([]);

    for (const id of [mine.id, shared.id]) await expectHidden(owner, id);
    await expectHidden(other, mine.id);
    for (const id of [mine.id, shared.id, everyone.id]) await expectHidden(stranger, id);
    const anonymous = appRouter.createCaller(await createTestContext());
    await expect(anonymous.dashboards.get({ dashboard: everyone.id })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  test("sharing a dashboard from a personal chat does not open the chat", async () => {
    const setup = await keyedTeam();
    const { member, other } = setup;
    const { chat, dashboard } = await save(setup, member);
    await dashboard.changeAudience({ scope: "shared", members: [other] });
    const view = await other.caller.dashboards.get({ dashboard: dashboard.id });
    // The draft names a reply in the creator's chat, which this reader cannot open.
    expect(view).toMatchObject({ canManage: false, isCreator: false, draft: null });
    const keys = await other.caller.dashboards.keys({ dashboard: dashboard.id });
    // The added reader can open history too, and gets only wraps meant for them.
    expect(keys.wraps.map((wrap) => [wrap.chatEpoch, wrap.userId])).toEqual([
      [1, other.id],
      [2, other.id],
    ]);
    expect(keys.signers.map((signer) => signer.userId)).toEqual([member.id]);
    await expect(other.caller.chats.get({ chatId: chat.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("widening must wrap earlier epochs, and only the creator changes the audience", async () => {
    const setup = await keyedTeam();
    const { owner, member } = setup;
    const { dashboard } = await save(setup, member);
    const incomplete = await dashboard.rotation(workspaceWide);
    await expect(
      member.caller.dashboards.setAudience({
        dashboard: dashboard.id,
        scope: "workspace",
        keys: incomplete,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expectHidden(owner, dashboard.id);

    await dashboard.changeAudience(workspaceWide);
    await expect(
      owner.caller.dashboards.setAudience({
        dashboard: dashboard.id,
        scope: "personal",
        keys: await dashboard.rotation(personal, owner.identity),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("narrowing drops the workspace's wraps and seals to a key the leavers never got", async () => {
    const setup = await keyedTeam();
    const { owner, member, other } = setup;
    const { chat, dashboard } = await save(setup, member, workspaceWide);
    const ownerChat = await createKeyedChat(setup, owner, "personal");
    await owner.caller.dashboards.answerChat({
      dashboard: dashboard.id,
      chatId: ownerChat.id,
      replyId: "r",
      answer: "always",
    });
    await dashboard.changeAudience({ scope: "shared", members: [other] });

    await expectHidden(owner, dashboard.id);
    const keys = await other.caller.dashboards.keys({ dashboard: dashboard.id });
    expect(keys.wraps.every((wrap) => wrap.recipient === "identity")).toBe(true);
    expect(keys.keyEpoch).toBe(2);

    // Removing the picked person: their old wraps never reach the new epoch.
    await dashboard.changeAudience(personal);
    await expectHidden(other, dashboard.id);
    const view = await member.caller.dashboards.get({ dashboard: dashboard.id });
    expect(view.content).toMatchObject({ revision: 1, epoch: 3 });
    expect(await dashboard.open(view.content!)).toMatchObject({ title: "Sales" });

    // The former manager's answer does not come back when it is widened again.
    await dashboard.changeAudience(workspaceWide);
    expect(await owner.caller.dashboards.alwaysAllowed({ chatId: ownerChat.id })).toEqual([]);
    expect(chat.id).not.toBe(ownerChat.id);
  });

  test("a removed workspace member loses access, and the next revision needs a new key", async () => {
    const setup = await keyedTeam();
    const { owner, member, other, workspace } = setup;
    const audience = { scope: "shared" as const, members: [owner, other] };
    const { dashboard } = await save(setup, member, audience);
    await other.caller.permissions.setPolicy({ workspace, editDashboards: "allow" });

    await owner.caller.workspaces.removeMember({
      workspace,
      userId: other.id,
      rotation: await setup.workspaceKeys.next([member.identity]),
    });
    await expectHidden(other, dashboard.id);
    const removed = createMemberRemovedHandler(async () => ports.db);
    await removed({ workspaceId: workspace, userId: other.id });
    await removed({ workspaceId: workspace, userId: other.id });

    const keys = await member.caller.dashboards.keys({ dashboard: dashboard.id });
    expect(keys).toMatchObject({ rekey: true, members: [owner.id] });
    const rename = async () =>
      member.caller.dashboards.revise({
        dashboard: dashboard.id,
        action: "rename",
        base: 1,
        content: await dashboard.seal(2),
      });
    await expect(rename()).rejects.toMatchObject({ code: "BAD_REQUEST" });

    dashboard.audience = { scope: "shared", members: [owner] };
    await member.caller.dashboards.rotate({
      dashboard: dashboard.id,
      ...(await dashboard.rotation()),
    });
    dashboard.epoch = 2;
    expect(await rename()).toEqual({ revision: 2 });
  });
});

describe("management", () => {
  test("viewers cannot manage; the creator and the workspace owner can", async () => {
    const setup = await keyedTeam();
    const { owner, member, other } = setup;
    const { dashboard } = await save(setup, member, workspaceWide);
    const target = { dashboard: dashboard.id };
    const content = await dashboard.seal(2, { title: "Renamed", program: 'root = Text("1")' });
    const rename = { ...target, action: "rename" as const, base: 1, content };

    const { dashboards: viewer } = other.caller;
    for (const attempt of [
      () => viewer.revise(rename),
      () => viewer.revise({ ...rename, action: "restore" }),
      () => viewer.setEnabled({ ...target, enabled: false }),
      () => viewer.setLocked({ ...target, locked: true }),
      () => viewer.history(target),
      () => viewer.revision({ ...target, revision: 1 }),
      () => viewer.allowedChats(target),
      () => viewer.delete(target),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await viewer.get(target)).toMatchObject({ revision: 1, enabled: true });

    expect(await owner.caller.dashboards.revise(rename)).toEqual({ revision: 2 });
    const renamed = await other.caller.dashboards.get(target);
    expect(await dashboard.open(renamed.content!)).toMatchObject({ title: "Renamed" });
    await member.caller.dashboards.delete(target);
    await expectHidden(member, dashboard.id);
  });

  test("a change prepared from an older revision leaves the dashboard as it is", async () => {
    const setup = await keyedTeam();
    const { dashboard } = await save(setup, setup.member);
    const target = { dashboard: dashboard.id, action: "rename" as const, base: 1 };
    const { dashboards: api } = setup.member.caller;
    await api.revise({ ...target, content: await dashboard.seal(2) });
    await expect(api.revise({ ...target, content: await dashboard.seal(2) })).rejects.toMatchObject(
      { code: "CONFLICT" },
    );
    await expect(
      api.revise({
        ...target,
        base: 2,
        content: { epoch: 2, title: junkBox(), program: junkBox() },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await api.get({ dashboard: dashboard.id })).toMatchObject({ revision: 2 });
  });

  test("restoring keeps the replaced revision, and turning off hides content but keeps everything", async () => {
    const setup = await keyedTeam();
    const { member, other, workspace } = setup;
    const { dashboard } = await save(setup, member, workspaceWide);
    const target = { dashboard: dashboard.id };
    const { dashboards: api } = member.caller;
    const edited = await dashboard.seal(2, { title: "New", program: 'root = Text("2")' });
    await api.revise({ ...target, action: "rename", base: 1, content: edited });
    const first = await dashboard.open(await api.revision({ ...target, revision: 1 }));
    await api.revise({
      ...target,
      action: "restore",
      base: 2,
      content: await dashboard.seal(3, first),
    });
    const latest = await api.get(target);
    expect(latest.revision).toBe(3);
    expect(await dashboard.open(latest.content!)).toEqual(first);
    expect(await dashboard.open(await api.revision({ ...target, revision: 2 }))).toMatchObject({
      title: "New",
    });
    expect((await api.history(target)).entries.map((entry) => entry.action)).toEqual([
      "restore",
      "rename",
      "create",
    ]);

    await api.setEnabled({ ...target, enabled: false });
    expect(await listed(other, workspace)).toEqual([]);
    expect(await other.caller.dashboards.get(target)).toMatchObject({
      enabled: false,
      title: null,
      content: null,
    });
    expect(await listed(member, workspace)).toEqual([dashboard.id]);
    await api.setEnabled({ ...target, enabled: true });
    expect(await other.caller.dashboards.get(target)).toMatchObject({
      scope: "workspace",
      revision: 3,
    });
  });

  test("history keeps every chat id, and links only chats the reader can open", async () => {
    const setup = await keyedTeam();
    const { owner, member } = setup;
    const { chat, dashboard } = await save(setup, member, workspaceWide);
    const open = await createKeyedChat(setup, member, "workspace");
    const gone = await createKeyedChat(setup, member, "workspace");
    // A model's edits are written by the turn; only the source chat matters here.
    for (const [index, chatId] of [open.id, gone.id].entries()) {
      const [first] = await ports.db
        .select()
        .from(dashboardRevisions)
        .where(eq(dashboardRevisions.dashboardId, dashboard.id));
      await ports.db
        .insert(dashboardRevisions)
        .values({ ...first!, revision: index + 2, action: "edit", chatId });
    }
    await member.caller.chats.delete({ chatId: gone.id });

    const chatsOf = async (user: ChatTestUser) =>
      (await user.caller.dashboards.history({ dashboard: dashboard.id })).entries.map(
        (entry) => entry.chat,
      );
    expect(await chatsOf(member)).toEqual([
      { id: gone.id, canOpen: false },
      { id: open.id, canOpen: true },
      { id: chat.id, canOpen: true },
    ]);
    // The member's private chat looks exactly like the deleted one.
    expect(await chatsOf(owner)).toEqual([
      { id: gone.id, canOpen: false },
      { id: open.id, canOpen: true },
      { id: chat.id, canOpen: false },
    ]);
  });
});

describe("chat permissions", () => {
  async function shared() {
    const setup = await keyedTeam();
    const { dashboard } = await save(setup, setup.member, workspaceWide);
    const chat = await createKeyedChat(setup, setup.member, "workspace");
    const state = async (user: ChatTestUser, replyId: string, chatId = chat.id) =>
      (await dashboardPermission(ports.db, dashboard.id, { chatId, userId: user.id, replyId }))
        .state;
    const answer = (
      user: ChatTestUser,
      choice: "once" | "always" | "deny",
      replyId = "reply-1",
      chatId = chat.id,
    ) =>
      user.caller.dashboards.answerChat({
        dashboard: dashboard.id,
        chatId,
        replyId,
        answer: choice,
      });
    return { setup, dashboard, chat, state, answer };
  }

  test("once and deny cover one reply, always covers that person in that chat", async () => {
    const { setup, chat, state, answer } = await shared();
    const { owner, member } = setup;
    expect(await state(member, "reply-1")).toBe("ask");
    await answer(member, "once");
    expect(await state(member, "reply-1")).toBe("allowed");
    expect(await state(member, "reply-2")).toBe("ask");
    await answer(member, "deny", "reply-2");
    expect(await state(member, "reply-2")).toBe("denied");
    expect(await state(member, "reply-3")).toBe("ask");

    await answer(member, "always", "reply-3");
    expect(await state(member, "reply-4")).toBe("allowed");
    // The other manager of the same dashboard in the same chat still gets asked.
    expect(await state(owner, "reply-4")).toBe("ask");

    const second = await createKeyedChat(setup, member, "personal");
    expect(await state(member, "reply-1", second.id)).toBe("ask");
    await answer(member, "always", "reply-1", second.id);
    expect(await state(member, "x", second.id)).toBe("allowed");
    expect(await state(member, "x", chat.id)).toBe("allowed");
  });

  test("someone who does not manage it cannot be asked, answer or see it as existing", async () => {
    const { setup, state, answer } = await shared();
    expect(await state(setup.other, "reply-1")).toBe("missing");
    await expect(answer(setup.other, "always")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(answer(setup.stranger, "always")).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A chat the manager cannot open is no place to allow it.
    const foreign = await createKeyedChat(setup, setup.other, "personal");
    await expect(answer(setup.member, "always", "r", foreign.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("removing a chat, locking and turning off take effect on the next call", async () => {
    const { setup, dashboard, chat, state, answer } = await shared();
    const { owner, member } = setup;
    const target = { dashboard: dashboard.id };
    await answer(member, "always");
    expect(await member.caller.dashboards.alwaysAllowed({ chatId: chat.id })).toEqual([
      dashboard.id,
    ]);
    // Any manager removes any chat, during the reply that is using it.
    await owner.caller.dashboards.removeChat({ ...target, chatId: chat.id, userId: member.id });
    expect(await state(member, "reply-1")).toBe("ask");

    await answer(member, "always");
    await owner.caller.dashboards.setEnabled({ ...target, enabled: false });
    expect(await state(member, "reply-1")).toBe("off");
    await owner.caller.dashboards.setEnabled({ ...target, enabled: true });
    expect(await state(member, "reply-1")).toBe("allowed");

    await owner.caller.dashboards.setLocked({ ...target, locked: true });
    expect(await state(member, "reply-1")).toBe("locked");
    expect(await member.caller.dashboards.allowedChats(target)).toEqual([]);
    await expect(answer(member, "once")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await setup.other.caller.dashboards.get(target)).content).not.toBeNull();
    await owner.caller.dashboards.setLocked({ ...target, locked: false });
    expect(await state(member, "reply-1")).toBe("ask");
  });

  test("a deleted chat takes its permission along and nothing else", async () => {
    const { setup, dashboard, chat, state, answer } = await shared();
    const { member } = setup;
    const second = await createKeyedChat(setup, member, "personal");
    await answer(member, "always");
    await answer(member, "always", "r", second.id);
    // The owner sees that a chat they cannot open is allowed, but not which.
    expect(
      (await setup.owner.caller.dashboards.allowedChats({ dashboard: dashboard.id })).map(
        (row) => row.chat,
      ),
    ).toEqual([
      { id: chat.id, canOpen: true },
      { id: second.id, canOpen: false },
    ]);
    await member.caller.chats.delete({ chatId: chat.id });
    expect(await state(member, "x", second.id)).toBe("allowed");
    const [row] = await member.caller.dashboards.managed({ workspace: setup.workspace });
    expect(row).toMatchObject({ allowedChats: 1, scope: "workspace", revision: 1 });
  });

  test("a chat takes at most ten always-allowed dashboards per person", async () => {
    const { setup, chat, dashboard, answer } = await shared();
    const { member } = setup;
    for (let index = 0; index < 10; index++) {
      const next = await new TestDashboard(setup, member, personal).create(chat.id);
      await member.caller.dashboards.answerChat({
        dashboard: next.id,
        chatId: chat.id,
        replyId: "r",
        answer: "always",
      });
    }
    await expect(answer(member, "always")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await answer(member, "once");
    expect(await member.caller.dashboards.alwaysAllowed({ chatId: chat.id })).not.toContain(
      dashboard.id,
    );
  });
});

describe("permission policy", () => {
  test("defaults to asking and belongs to one person in one workspace", async () => {
    const { owner, member, stranger, workspace } = await keyedTeam();
    const { id: second } = await member.caller.workspaces.create();
    const ask = { createDashboards: "ask", editDashboards: "ask" } as const;
    expect(await member.caller.permissions.policy({ workspace })).toEqual(ask);

    await member.caller.permissions.setPolicy({ workspace, editDashboards: "allow" });
    expect(await member.caller.permissions.policy({ workspace })).toEqual({
      createDashboards: "ask",
      editDashboards: "allow",
    });
    await member.caller.permissions.setPolicy({ workspace, createDashboards: "allow" });
    expect(await member.caller.permissions.policy({ workspace })).toEqual({
      createDashboards: "allow",
      editDashboards: "allow",
    });
    expect(await owner.caller.permissions.policy({ workspace })).toEqual(ask);
    expect(await member.caller.permissions.policy({ workspace: second })).toEqual(ask);
    await expect(stranger.caller.permissions.policy({ workspace })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

test("a workspace key rotation replaces stale wraps through the owner", async () => {
  const setup = await keyedTeam();
  const { owner, member, other, workspace } = setup;
  const { dashboard } = await save(setup, member, workspaceWide);
  await owner.caller.workspaces.removeMember({
    workspace,
    userId: other.id,
    rotation: await setup.workspaceKeys.next([member.identity]),
  });
  const stale = await owner.caller.dashboards.staleWraps({ workspace, cursor: null });
  expect(stale.page.map((wrap) => wrap.dashboard)).toEqual([dashboard.id]);
  expect(await member.caller.dashboards.keys({ dashboard: dashboard.id })).toMatchObject({
    staleForWorkspace: true,
  });

  const memberKeyId = setup.workspaceKeys.memberKeys.get(2)!;
  setup.workspaceWrap = { epoch: 2, memberKeyId };
  const [wrap] = dashboard.wraps(1, dashboard.targets());
  await owner.caller.dashboards.replaceWraps({
    workspace,
    replacements: [{ oldWrap: stale.page[0]!.id, wrap: wrap! }],
  });
  expect((await owner.caller.dashboards.staleWraps({ workspace, cursor: null })).page).toEqual([]);
  // The rewrap keeps it readable; new content still needs a fresh epoch, which the owner may start.
  await owner.caller.dashboards.rotate({
    dashboard: dashboard.id,
    ...(await dashboard.rotation(workspaceWide, owner.identity)),
  });
  const [row] = await ports.db.select().from(dashboards).where(eq(dashboards.id, dashboard.id));
  expect(row).toMatchObject({ keyEpoch: 2, latestRevision: 1 });
  dashboard.epoch = 2;
  await expect(
    owner.caller.dashboards.rotate({
      dashboard: dashboard.id,
      ...(await dashboard.rotation(workspaceWide, owner.identity)),
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});
