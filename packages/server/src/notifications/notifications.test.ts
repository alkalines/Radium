import { beforeAll, describe, expect, test } from "bun:test";
import {
  limitNotificationBody,
  type NotificationKind,
  notificationAad,
} from "contracts/notifications/contract";
import { and, eq, sql } from "drizzle-orm";
import { fromBase64Url, generateEncryptionKeyPair, openBox } from "radium-crypto";

import { newId } from "platform/db/id";
import { jobs } from "platform/db/schema/jobs";
import { notifications, pushSubscriptions } from "observability/db/schema/notifications";
import { getJobDefinition } from "platform/jobs/registry";
import type { Database } from "platform/ports/types";
import { createTestContext, createTestUser, getTestServices } from "../test/auth";
import { type ChatTestUser, signedInWithKeys } from "../test/chats";
import { appRouter } from "../trpc/router";
import { PUSH_NOTIFICATION_JOB } from "observability/notifications/jobs";
import { notify, notifyBestEffort } from "observability/notifications/notify";
import {
  pushNotification,
  type PushOutcome,
  type PushSender,
  type WebPushConfig,
} from "observability/notifications/push";
import { pruneNotifications } from "observability/notifications/retention";

let db: Database;

beforeAll(async () => {
  db = (await getTestServices()).ports.db;
});

const config: WebPushConfig = {
  publicKey: "public",
  privateKey: "private",
  subject: "mailto:a@b.c",
};
const ENDPOINT = "https://fcm.googleapis.com/fcm/send";

let sequence = 0;
const endpoint = () => `${ENDPOINT}/device-${crypto.randomUUID()}-${sequence++}`;

/** A signed-in user with an active identity (the notification content is sealed to it). */
async function user() {
  const signedIn = await signedInWithKeys();
  const { id: workspace } = await signedIn.caller.workspaces.create();
  return { ...signedIn, workspace };
}

async function anonymous() {
  return appRouter.createCaller(await createTestContext());
}

function emit(
  userId: string,
  input: { kind?: NotificationKind; workspaceId?: string; body?: string } = {},
) {
  return db.transaction((tx) =>
    notify(tx, {
      userId,
      kind: input.kind ?? "limit_low",
      workspaceId: input.workspaceId,
      body: input.body,
    }),
  );
}

async function emitted(userId: string, input?: Parameters<typeof emit>[1]) {
  const result = await emit(userId, input);
  if (!result) throw new Error("Expected a notification");
  return result.id;
}

async function row(id: string) {
  const [found] = await db.select().from(notifications).where(eq(notifications.id, id));
  return found!;
}

/** The queued fallback jobs of one notification. */
function jobsFor(notification: string) {
  return db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.type, PUSH_NOTIFICATION_JOB),
        sql`${jobs.payload}->>'notification' = ${notification}`,
      ),
    );
}

function subscribe(user: ChatTestUser, url = endpoint(), label = "Firefox on Linux") {
  return user.caller.notifications.subscribe({
    endpoint: url,
    p256dh: "p256",
    auth: "auth",
    label,
  });
}

/** A fake push service recording what it was sent; `outcome` answers per endpoint. */
function fakePushService(outcome: (endpoint: string) => PushOutcome = () => ({ ok: true })) {
  const sent: Array<{ endpoint: string; payload: string; ttl: number; urgency: string }> = [];
  const send: PushSender = async (target, payload, options) => {
    sent.push({
      endpoint: target.endpoint,
      payload,
      ttl: options.ttlSeconds,
      urgency: options.urgency,
    });
    return outcome(target.endpoint);
  };
  return { sent, send };
}

describe("creating notifications", () => {
  test("a category switched off creates no row; categories change independently", async () => {
    const alice = await user();
    await alice.caller.notifications.setPreference({
      category: "limits",
      enabled: false,
      sound: false,
    });
    await alice.caller.notifications.setPreference({
      category: "failed",
      enabled: true,
      sound: false,
    });

    expect(await emit(alice.id, { kind: "limit_low", workspaceId: alice.workspace })).toBeNull();
    expect(await alice.caller.notifications.recent()).toEqual([]);
    // The other categories still notify.
    expect(
      await emit(alice.id, { kind: "session_failed", workspaceId: alice.workspace }),
    ).not.toBeNull();

    // Changing one category never drops the other's saved choice.
    expect(await alice.caller.notifications.preferences()).toEqual({
      finished: { enabled: true, sound: true },
      attention: { enabled: true, sound: true },
      failed: { enabled: true, sound: false },
      limits: { enabled: false, sound: false },
      workers: { enabled: true, sound: false },
    });

    await alice.caller.notifications.setPreference({
      category: "limits",
      enabled: true,
      sound: true,
    });
    expect(
      await emit(alice.id, { kind: "limit_low", workspaceId: alice.workspace }),
    ).not.toBeNull();
  });

  test("the sealed box opens with the recipient's identity under its AAD and nothing else", async () => {
    const alice = await user();
    const body = `Work account · OpenRouter · ${"x".repeat(300)}`;
    const id = await emitted(alice.id, { workspaceId: alice.workspace, body });

    const [view] = await alice.caller.notifications.recent();
    expect(view).toMatchObject({
      id,
      kind: "limit_low",
      category: "limits",
      userId: alice.id,
      workspace: alice.workspace,
      title: "Usage limit low",
      body: "Workspace",
      path: "/gateway/limits",
      claimed: false,
      pushed: false,
    });
    expect(view!.sealed?.keyId).toBe(alice.identity.keyId);

    const box = fromBase64Url(view!.sealed!.box);
    const aad = notificationAad(alice.id, alice.workspace, id);
    const opened = JSON.parse(
      new TextDecoder().decode(
        await openBox({ seed: alice.identity.encryption.seed, box, aad, pad: "short" }),
      ),
    );
    // The title is the generic headline; the body is bounded.
    expect(opened).toEqual({ title: "Usage limit low", body: body.slice(0, 160) });

    const rejected = (input: { seed: Uint8Array; aad: typeof aad }) =>
      openBox({ box, pad: "short", ...input });
    const stranger = await generateEncryptionKeyPair();
    await expect(rejected({ seed: stranger.seed, aad })).rejects.toThrow();
    await expect(
      rejected({
        seed: alice.identity.encryption.seed,
        aad: notificationAad(alice.id, alice.workspace, newId()),
      }),
    ).rejects.toThrow();
    await expect(
      rejected({
        seed: alice.identity.encryption.seed,
        aad: notificationAad(newId(), alice.workspace, id),
      }),
    ).rejects.toThrow();
  });

  test("a user without an identity gets a generic row, never plaintext", async () => {
    const created = await createTestUser();
    const caller = appRouter.createCaller(await createTestContext(created.headers));
    const id = await emitted(created.id, { body: "Secret credential · Provider" });

    const stored = await row(id);
    expect(stored.sealedKeyId).toBeNull();
    expect(stored.sealedBox).toBeNull();
    const [view] = await caller.notifications.recent();
    expect(view).toMatchObject({ id, title: "Usage limit low", body: "Workspace" });
    expect(view!.sealed).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain("Secret credential");
  });

  test("the fallback job is enqueued with the row, ten seconds later", async () => {
    const alice = await user();
    const before = Date.now();
    const id = await emitted(alice.id);
    expect(getJobDefinition(PUSH_NOTIFICATION_JOB)).toBeDefined();
    expect(await jobsFor(id)).toHaveLength(1);
    const [job] = await jobsFor(id);
    expect(job!.runAt.getTime() - before).toBeGreaterThanOrEqual(9_000);
    expect(job!.runAt.getTime() - before).toBeLessThan(15_000);

    // A rolled-back transaction leaves neither the row nor its job.
    let doomed: string | undefined;
    await expect(
      db.transaction(async (tx) => {
        doomed = (await notify(tx, { userId: alice.id, kind: "limit_low" }))?.id;
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(doomed).toBeString();
    expect(await db.select().from(notifications).where(eq(notifications.id, doomed!))).toEqual([]);
    expect(await jobsFor(doomed!)).toEqual([]);
  });

  test("a failing notification rolls back to its savepoint and spares the caller's write", async () => {
    const alice = await user();
    const urlBefore = endpoint();
    await db.transaction(async (tx) => {
      await tx.insert(pushSubscriptions).values({
        id: newId(),
        userId: alice.id,
        endpoint: urlBefore,
        p256dh: "p",
        auth: "a",
        label: "Main write",
      });
      // A Session that does not exist violates the foreign key.
      expect(
        await notifyBestEffort(tx, {
          userId: alice.id,
          kind: "session_finished",
          chatId: "missing",
        }),
      ).toBeNull();
      await tx.insert(pushSubscriptions).values({
        id: newId(),
        userId: alice.id,
        endpoint: endpoint(),
        p256dh: "p",
        auth: "a",
        label: "After the failure",
      });
    });

    expect(
      (await alice.caller.notifications.devices({})).map((device) => device.label).sort(),
    ).toEqual(["After the failure", "Main write"]);
    expect(await alice.caller.notifications.recent()).toEqual([]);
  });
});

describe("the inbox", () => {
  test("only the recipient sees a notification and can claim it", async () => {
    const [alice, bob] = await Promise.all([user(), user()]);
    const id = await emitted(alice.id, { workspaceId: alice.workspace });

    expect(await bob.caller.notifications.recent()).toEqual([]);
    expect(await bob.caller.notifications.claim({ notification: id })).toBe(false);
    expect((await row(id)).seenAt).toBeNull();

    await expect((await anonymous()).notifications.recent()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      (await anonymous()).notifications.claim({ notification: id }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // The stranger's attempt did not consume the claim.
    expect(await alice.caller.notifications.claim({ notification: id })).toBe(true);
  });

  test("exactly one of many concurrent claims wins; the row then reads as claimed", async () => {
    const alice = await user();
    const id = await emitted(alice.id);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => alice.caller.notifications.claim({ notification: id })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await alice.caller.notifications.claim({ notification: id })).toBe(false);
    expect((await alice.caller.notifications.recent())[0]).toMatchObject({
      claimed: true,
      pushed: false,
    });
  });

  test("a stale or already pushed notification cannot be claimed", async () => {
    const alice = await user();
    const stale = await emitted(alice.id);
    await db
      .update(notifications)
      .set({ createdAt: new Date(Date.now() - 6 * 60_000) })
      .where(eq(notifications.id, stale));
    expect(await alice.caller.notifications.claim({ notification: stale })).toBe(false);

    const fresh = await emitted(alice.id);
    await db.update(notifications).set({ pushedAt: new Date() }).where(eq(notifications.id, fresh));
    expect(await alice.caller.notifications.claim({ notification: fresh })).toBe(false);
    expect(
      (await alice.caller.notifications.recent()).find((item) => item.id === fresh),
    ).toMatchObject({
      pushed: true,
    });
  });

  test("recent lists the 20 newest, newest first", async () => {
    const alice = await user();
    const ids: string[] = [];
    for (let index = 0; index < 22; index++) {
      const id = await emitted(alice.id);
      await db
        .update(notifications)
        .set({ createdAt: new Date(Date.now() - (22 - index) * 1_000) })
        .where(eq(notifications.id, id));
      ids.push(id);
    }
    const recent = await alice.caller.notifications.recent();
    expect(recent.map((item) => item.id)).toEqual(ids.slice(2).reverse());
  });

  test("preferences answer defaults first; setting needs a session", async () => {
    const alice = await user();
    expect((await alice.caller.notifications.preferences()).limits).toEqual({
      enabled: true,
      sound: false,
    });
    await expect(
      (await anonymous()).notifications.setPreference({
        category: "finished",
        enabled: false,
        sound: false,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // Another user's preferences are untouched.
    const bob = await user();
    await alice.caller.notifications.setPreference({
      category: "finished",
      enabled: false,
      sound: false,
    });
    expect((await bob.caller.notifications.preferences()).finished.enabled).toBe(true);
  });

  test("pruning deletes only notifications older than seven days", async () => {
    const alice = await user();
    const old = await emitted(alice.id);
    const recent = await emitted(alice.id);
    await db
      .update(notifications)
      .set({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
      .where(eq(notifications.id, old));

    expect(await pruneNotifications(db)).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(notifications).where(eq(notifications.id, old))).toEqual([]);
    expect(await db.select().from(notifications).where(eq(notifications.id, recent))).toHaveLength(
      1,
    );
  });
});

describe("the push fallback", () => {
  test("pushes once with the sealed payload, records delivery and never repeats", async () => {
    const alice = await user();
    await subscribe(alice);
    await subscribe(alice, endpoint(), "Chrome on Linux");
    const id = await emitted(alice.id, {
      workspaceId: alice.workspace,
      body: "Work · OpenRouter · Weekly",
    });
    const service = fakePushService();

    expect(await pushNotification({ db, config, send: service.send }, id)).toBe(2);
    expect(service.sent).toHaveLength(2);
    const payload = JSON.parse(service.sent[0]!.payload);
    expect(payload).toMatchObject({
      id,
      kind: "limit_low",
      category: "limits",
      userId: alice.id,
      sealed: { keyId: alice.identity.keyId },
      title: "Usage limit low",
      body: "Workspace",
      path: "/gateway/limits",
      workspace: alice.workspace,
    });
    // Routing metadata and the sealed box only: the body's plaintext never leaves the server.
    expect(service.sent[0]!.payload).not.toContain("OpenRouter");
    const box = fromBase64Url(payload.sealed.box);
    const opened = await openBox({
      seed: alice.identity.encryption.seed,
      box,
      aad: notificationAad(alice.id, alice.workspace, id),
      pad: "short",
    });
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual({
      title: "Usage limit low",
      body: "Work · OpenRouter · Weekly",
    });
    expect(service.sent[0]).toMatchObject({ ttl: 12 * 60 * 60, urgency: "normal" });

    const stored = await row(id);
    expect(stored.pushedAt).not.toBeNull();
    expect(stored).toMatchObject({ pushDevices: 2, pushDelivered: 2 });
    const devices = await alice.caller.notifications.devices({});
    expect(devices.every((device) => device.lastDeliveredAt !== undefined)).toBe(true);
    expect((await alice.caller.notifications.recent())[0]).toMatchObject({ pushed: true });

    // A retried or overlapping run sends nothing more.
    expect(await pushNotification({ db, config, send: service.send }, id)).toBeNull();
    expect(
      (
        await Promise.all([
          pushNotification({ db, config, send: service.send }, id),
          pushNotification({ db, config, send: service.send }, id),
        ])
      ).every((result) => result === null),
    ).toBe(true);
    expect(service.sent).toHaveLength(2);
  });

  test("concurrent runs of one notification push it once", async () => {
    const alice = await user();
    await subscribe(alice);
    const id = await emitted(alice.id);
    const service = fakePushService();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => pushNotification({ db, config, send: service.send }, id)),
    );
    expect(results.filter((count) => count !== null)).toEqual([1]);
    expect(service.sent).toHaveLength(1);
  });

  test("session outcomes use the shorter TTL and high urgency", async () => {
    const alice = await user();
    await subscribe(alice);
    const id = await emitted(alice.id, { kind: "session_failed", workspaceId: alice.workspace });
    const service = fakePushService();
    await pushNotification({ db, config, send: service.send }, id);
    expect(service.sent[0]).toMatchObject({ ttl: 60 * 60, urgency: "high" });
    expect(JSON.parse(service.sent[0]!.payload)).toMatchObject({ category: "failed" });
  });

  test("a claimed notification is not pushed", async () => {
    const alice = await user();
    await subscribe(alice);
    const id = await emitted(alice.id);
    expect(await alice.caller.notifications.claim({ notification: id })).toBe(true);

    const service = fakePushService();
    expect(await pushNotification({ db, config, send: service.send }, id)).toBeNull();
    expect(service.sent).toEqual([]);
    expect((await row(id)).pushedAt).toBeNull();
  });

  test("without Web Push configured or a device nothing is sent and the row stays unpushed", async () => {
    const alice = await user();
    const bob = await user();
    await subscribe(bob);
    const service = fakePushService();

    const noDevice = await emitted(alice.id);
    expect(await pushNotification({ db, config, send: service.send }, noDevice)).toBeNull();
    // Another user's device is not the recipient's.
    expect(service.sent).toEqual([]);
    expect((await row(noDevice)).pushedAt).toBeNull();

    await subscribe(alice);
    const unconfigured = await emitted(alice.id);
    expect(
      await pushNotification({ db, config: null, send: service.send }, unconfigured),
    ).toBeNull();
    expect(service.sent).toEqual([]);
    expect((await row(unconfigured)).pushedAt).toBeNull();
  });

  test("a gone subscription (404/410) is dropped; other failures keep it", async () => {
    const alice = await user();
    const gone404 = endpoint();
    const gone410 = endpoint();
    const flaky = endpoint();
    const good = endpoint();
    for (const url of [gone404, gone410, flaky, good]) await subscribe(alice, url);
    const id = await emitted(alice.id);
    const service = fakePushService((url) => {
      if (url === gone404) return { ok: false, status: 404 };
      if (url === gone410) return { ok: false, status: 410 };
      if (url === flaky) return { ok: false, status: 500 };
      return { ok: true };
    });

    expect(await pushNotification({ db, config, send: service.send }, id)).toBe(1);
    const left = await db
      .select({
        endpoint: pushSubscriptions.endpoint,
        delivered: pushSubscriptions.lastDeliveredAt,
      })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, alice.id));
    expect(left.map((item) => item.endpoint).sort()).toEqual([flaky, good].sort());
    expect(left.find((item) => item.endpoint === good)?.delivered).not.toBeNull();
    expect(left.find((item) => item.endpoint === flaky)?.delivered).toBeNull();
    expect(await row(id)).toMatchObject({ pushDevices: 4, pushDelivered: 1 });
  });
});

describe("push devices", () => {
  test("only known push services are accepted", async () => {
    const alice = await user();
    const refuse = (url: string) =>
      expect(subscribe(alice, url)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await refuse("https://evil.example/fcm.googleapis.com");
    await refuse("https://fcm.googleapis.com.evil.example/send/1");
    await refuse("http://fcm.googleapis.com/fcm/send/1");
    await refuse("https://fcm.googleapis.com:8443/fcm/send/1");
    await refuse("https://user:pass@fcm.googleapis.com/fcm/send/1");
    await refuse("https://127.0.0.1/send");
    await refuse("not a url");
    await refuse(`https://fcm.googleapis.com/${"a".repeat(2100)}`);
    expect(await alice.caller.notifications.devices({})).toEqual([]);

    for (const url of [
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://wns2-par02p.notify.windows.com/w/?token=abc",
      "https://web.push.apple.com/abc",
      "https://fcm.googleapis.com/fcm/send/abc",
    ]) {
      await subscribe(alice, url);
    }
    expect(await alice.caller.notifications.devices({})).toHaveLength(4);
  });

  test("the list marks this browser, hides endpoints and keys, and is the caller's own", async () => {
    const [alice, bob] = await Promise.all([user(), user()]);
    const mine = endpoint();
    await subscribe(alice, mine, "  Firefox on Linux  ");
    await subscribe(alice, endpoint(), "");
    await subscribe(bob, endpoint(), "Bob's phone");

    const devices = await alice.caller.notifications.devices({ endpoint: mine });
    expect(devices).toHaveLength(2);
    expect(devices.filter((device) => device.current)).toHaveLength(1);
    expect(devices.find((device) => device.current)?.label).toBe("Firefox on Linux");
    expect(devices.map((device) => device.label).sort()).toEqual(["Browser", "Firefox on Linux"]);
    for (const device of devices) {
      expect(Object.keys(device).sort()).toEqual(["createdAt", "current", "id", "label"]);
    }
    expect(JSON.stringify(devices)).not.toContain("fcm.googleapis.com");
    expect(JSON.stringify(devices)).not.toContain("p256");
    // Bob's endpoint does not mark a device of Alice, and she never sees his.
    expect(
      (await alice.caller.notifications.devices({})).some(
        (device) => device.label === "Bob's phone",
      ),
    ).toBe(false);
    await expect((await anonymous()).notifications.devices({})).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  test("resubscribing keeps one row, an endpoint moves to the latest user, at most 20 devices", async () => {
    const [alice, bob] = await Promise.all([user(), user()]);
    const shared = endpoint();
    const { id } = await subscribe(alice, shared, "Alice's");
    expect((await subscribe(alice, shared, "Renamed")).id).toBe(id);
    expect((await alice.caller.notifications.devices({})).map((device) => device.label)).toEqual([
      "Renamed",
    ]);

    // The browser profile now belongs to Bob: pushes follow him.
    expect((await subscribe(bob, shared, "Bob's")).id).toBe(id);
    expect(await alice.caller.notifications.devices({})).toEqual([]);
    expect((await bob.caller.notifications.devices({})).map((device) => device.id)).toEqual([id]);

    // Alice cannot remove Bob's device, by id or by endpoint.
    await alice.caller.notifications.unsubscribe({ device: id });
    await alice.caller.notifications.unsubscribe({ endpoint: shared });
    expect(await bob.caller.notifications.devices({})).toHaveLength(1);

    for (let index = 0; index < 20; index++) await subscribe(alice);
    await expect(subscribe(alice)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await alice.caller.notifications.devices({})).toHaveLength(20);
  });

  test("the cap holds under concurrent subscriptions and moving an endpoint counts", async () => {
    const [alice, bob] = await Promise.all([user(), user()]);
    const results = await Promise.allSettled(Array.from({ length: 24 }, () => subscribe(alice)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(20);
    expect(await alice.caller.notifications.devices({})).toHaveLength(20);

    const bobs = endpoint();
    await subscribe(bob, bobs);
    await expect(subscribe(alice, bobs)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await bob.caller.notifications.devices({})).toHaveLength(1);
  });

  test("unsubscribing removes this user's device by id or by endpoint", async () => {
    const alice = await user();
    const byEndpoint = endpoint();
    const { id } = await subscribe(alice);
    await subscribe(alice, byEndpoint);

    await alice.caller.notifications.unsubscribe({ device: id });
    expect(await alice.caller.notifications.devices({ endpoint: byEndpoint })).toMatchObject([
      { current: true },
    ]);
    await alice.caller.notifications.unsubscribe({ endpoint: byEndpoint });
    expect(await alice.caller.notifications.devices({})).toEqual([]);
    await expect(alice.caller.notifications.unsubscribe({})).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  test("the push configuration needs a session and reports an unconfigured server", async () => {
    const alice = await user();
    expect(await alice.caller.notifications.pushConfig()).toEqual({ publicKey: null });
    await expect((await anonymous()).notifications.pushConfig()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});

test("the limit body helper bounds each part", () => {
  expect(limitNotificationBody({ credential: "c".repeat(200), provider: "p", meter: "m" })).toBe(
    `${"c".repeat(80)} · p · m`,
  );
});
