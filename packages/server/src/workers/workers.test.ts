import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createTRPCClient, createWSClient, wsLink } from "@trpc/client";
import type { ToolSet } from "ai";
import crossws from "crossws/adapters/bun";
import { WORKER_SOCKET_CLOSE_CODE } from "contracts/worker/auth";
import { workerTaskAad, skillSettingsAad, sealedSkillSettingsSchema } from "contracts/worker/tasks";
import { and, eq } from "drizzle-orm";
import {
  buildAad,
  fromBase64Url,
  openRequestRecipient,
  randomBytes,
  sealSym,
  sign,
  skillSettingsStatement,
  toBase64Url,
  unpad,
  utf8,
} from "radium-crypto";

import { authorizeChat } from "chatroom/chats/access";
import {
  e2eeWorkerPairings,
  workerChatCalls,
  workerEnrollments,
  workerTasks,
} from "agent-runtime/db/schema/workers";
import { tokenDigest } from "agent-runtime/workers/issuer";
import { apiKeys } from "gateway/db/schema/gateway";
import { workers as workersTable } from "platform/db/schema/workers";
import { workspaces } from "platform/db/schema/workspaces";
import { trackSocketLifecycle, type Services } from "../http/services";
import { invalidationFeed } from "platform/live/invalidations";
import { readLog } from "platform/live/log";
import { clearPresence } from "agent-runtime/workers/presence";
import type { LiveEvent } from "platform/live/subscription";
import type { Database } from "platform/ports/types";
import { createTestContext, getTestServices } from "../test/auth";
import { createKeyedChat, keyedTeam, type KeyedTeam } from "../test/chats";
import { fakeSealedKey } from "../test/e2ee";
import {
  accessToken,
  AUDIENCE,
  certifiedWorker,
  enroll,
  machineKey,
  type MachineKey,
  publishKeys,
  randomKeyId,
  type TestWorker,
  workerCaller,
} from "../test/workers";
import { createContext } from "platform/trpc/context";
import { type AppRouter, appRouter } from "../trpc/router";
import { createTRPCWebSocketHooks } from "platform/trpc/ws-bridge";
import { buildWorkerChatTools } from "agent-runtime/workers/chat-tools";
import type { WorkerNotice } from "agent-runtime/workers/downlink";
import { pruneWorkerTasks } from "agent-runtime/workers/tasks";

type Caller = ReturnType<typeof appRouter.createCaller>;

let db: Database;
let services: Services;
let anonymous: Caller;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  services = await getTestServices();
  const context = await createTestContext();
  db = context.db;
  anonymous = appRouter.createCaller(context);

  // `/api/ws` as `src/http/ws.ts` serves it, over the test services.
  const bridge = createTRPCWebSocketHooks({
    router: appRouter,
    createContext: async ({ request, connectionParams, socket }) => {
      await trackSocketLifecycle(services, socket, connectionParams?.token);
      return createContext(services, { request, connectionParams });
    },
  });
  const ws = crossws({ hooks: bridge.hooks });
  server = Bun.serve({
    port: 0,
    websocket: ws.websocket,
    fetch: (request, bunServer) => ws.handleUpgrade(request, bunServer),
  });
});

afterAll(async () => {
  await server.stop(true);
});

/**
 * The Worker's downlink over its socket, as `packages/worker` subscribes to it: notices received
 * and socket close codes, with `until` resolving once a condition holds.
 */
function downlink(token: string) {
  const notices: WorkerNotice[] = [];
  const closes: (number | undefined)[] = [];
  const waiters = new Set<() => void>();
  const changed = () => {
    for (const waiter of waiters) waiter();
  };
  const socket = createWSClient({
    url: `ws://localhost:${server.port}/api/ws`,
    connectionParams: () => ({ token }),
    retryDelayMs: () => 20,
    onClose(cause) {
      closes.push(cause?.code);
      changed();
    },
  });
  const client = createTRPCClient<AppRouter>({ links: [wsLink({ client: socket })] });
  let synced = false;
  const subscription = client.worker.downlink.subscribe(
    {},
    {
      onData({ data }: { data: LiveEvent<{ notice: WorkerNotice }> }) {
        if (data.type === "sync") synced = true;
        else notices.push(data.data.notice);
        changed();
      },
    },
  );
  const until = (condition: () => boolean) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const check = () => {
      if (!condition()) return;
      waiters.delete(check);
      resolve();
    };
    waiters.add(check);
    check();
    return promise;
  };
  return {
    notices,
    closes,
    until,
    ready: until(() => synced),
    close() {
      subscription.unsubscribe();
      void socket.close();
    },
  };
}

describe("enrollment and machine authentication", () => {
  test("setup codes are owner-only and need workspace keys", async () => {
    const setup = await keyedTeam();
    await expect(
      setup.member.caller.workers.createEnrollment({ workspace: setup.workspace, name: "x" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      setup.stranger.caller.workers.createEnrollment({ workspace: setup.workspace, name: "x" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      anonymous.workers.createEnrollment({ workspace: setup.workspace, name: "x" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const { id: keyless } = await setup.owner.caller.workspaces.create();
    await expect(
      setup.owner.caller.workers.createEnrollment({ workspace: keyless, name: "x" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const bundle = await setup.owner.caller.workers.createEnrollment({
      workspace: setup.workspace,
      name: "  Laptop  ",
    });
    expect(bundle).toMatchObject({ serverUrl: AUDIENCE, enrollmentId: expect.any(String) });
    expect(bundle.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("a setup code enrolls one key; retries return the same identity, other keys are refused", async () => {
    const setup = await keyedTeam();
    const bundle = await setup.owner.caller.workers.createEnrollment({
      workspace: setup.workspace,
      name: "Laptop",
    });
    const key = await machineKey();
    const requestId = crypto.randomUUID();
    const complete = async (machine: MachineKey, token = bundle.token, request = requestId) => {
      const challenge = await anonymous.worker.auth.challenge({
        kind: "enroll",
        enrollmentId: bundle.enrollmentId,
        requestId: request,
        publicKey: machine.publicKey,
      });
      return anonymous.worker.auth.complete({
        challengeId: challenge.challengeId,
        proof: await machine.prove(challenge.challengeId),
        token,
      });
    };

    const wrongToken = toBase64Url(randomBytes(32));
    await expect(complete(key, wrongToken)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const identity = await complete(key);
    expect(identity).toMatchObject({ workspaceId: setup.workspace, identityEpoch: 1 });
    expect(await complete(key)).toEqual(identity);

    // The code is spent: neither another key nor another request id gets a second Worker.
    await expect(complete(await machineKey())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(complete(key, bundle.token, crypto.randomUUID())).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    // Recovery proves the original key without the token.
    const recover = async (machine: MachineKey) => {
      const challenge = await anonymous.worker.auth.challenge({
        kind: "recover",
        enrollmentId: bundle.enrollmentId,
        requestId,
        publicKey: machine.publicKey,
      });
      return anonymous.worker.auth.complete({
        challengeId: challenge.challengeId,
        proof: await machine.prove(challenge.challengeId),
      });
    };
    expect(await recover(key)).toEqual(identity);
    await expect(recover(await machineKey())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  test("a proof must match the challenge's key and audience and is admitted once", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    const challenge = await anonymous.worker.auth.challenge({
      kind: "token",
      workspaceId: worker.workspaceId,
      workerId: worker.id,
      keyId: worker.keyId,
    });

    const impostor = await machineKey();
    await expect(
      anonymous.worker.auth.complete({
        challengeId: challenge.challengeId,
        proof: await impostor.prove(challenge.challengeId),
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      anonymous.worker.auth.complete({
        challengeId: challenge.challengeId,
        proof: await worker.key.prove(challenge.challengeId, "https://elsewhere.example"),
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const proof = await worker.key.prove(challenge.challengeId);
    expect(
      await anonymous.worker.auth.complete({ challengeId: challenge.challengeId, proof }),
    ).toMatchObject({ token: expect.any(String) });
    await expect(
      anonymous.worker.auth.complete({ challengeId: challenge.challengeId, proof }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  test("revocation and archive cut access on the next call; members cannot revoke", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    expect(await worker.caller.worker.current()).toMatchObject({
      workerId: worker.id,
      name: "Laptop",
      identityEpoch: 1,
    });
    await expect(anonymous.worker.current()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // A browser session is not a Worker identity.
    await expect(setup.owner.caller.worker.current()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    await expect(
      setup.member.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id });
    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id });

    await expect(worker.caller.worker.current()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(accessToken({ ...worker, workerId: worker.id }, worker.key)).rejects.toMatchObject(
      { code: "UNAUTHORIZED" },
    );
    expect(await setup.owner.caller.workers.list({ workspace: setup.workspace })).toMatchObject([
      { workerId: worker.id, status: "revoked", identityEpoch: 2 },
    ]);

    const second = await enroll(setup, "Desktop");
    await db
      .update(workspaces)
      .set({ archivedAt: new Date() })
      .where(eq(workspaces.id, setup.workspace));
    await expect(second.caller.worker.current()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  test("presence and the owner's list; members do not see Workers", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    await expect(
      worker.caller.worker.reportPresence({ tempDirectory: "relative/dir" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium" });

    const [listed] = await setup.owner.caller.workers.list({ workspace: setup.workspace });
    expect(listed).toMatchObject({
      workerId: worker.id,
      status: "active",
      tempDirectory: "/tmp/radium",
      gateway: { access: "off", telemetry: "workspace" },
    });
    expect(Date.now() - (listed?.lastSeenAt ?? 0)).toBeLessThan(10_000);
    await expect(
      setup.member.caller.workers.list({ workspace: setup.workspace }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("returning from offline announces workers.list to the owner once", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    // The owner's invalidation feed entries naming `workers.list`, oldest first.
    const listAnnouncements = async () => {
      const page = await readLog(services.ports.kv, invalidationFeed(setup.owner.id), {
        after: null,
        from: "start",
        count: 200,
      });
      return page.entries.flatMap((entry) => {
        const parsed = JSON.parse(entry.data) as {
          keys: { path: string[]; input?: { workspace?: string } }[];
        };
        return parsed.keys.filter((key) => key.path.join(".") === "workers.list");
      });
    };

    await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium" });
    const afterFirst = await listAnnouncements();
    expect(afterFirst.length).toBeGreaterThan(0);
    expect(afterFirst.at(-1)?.input).toEqual({ workspace: setup.workspace });

    // A steady-state heartbeat inside the presence window announces nothing new.
    await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium" });
    expect(await listAnnouncements()).toHaveLength(afterFirst.length);

    // The presence key lapsing (offline past the window) makes the next report a return:
    // exactly one more announcement, so open tabs refetch presence without a reload.
    await clearPresence(services.ports.kv, worker.id);
    await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium" });
    const afterReturn = await listAnnouncements();
    expect(afterReturn).toHaveLength(afterFirst.length + 1);
    expect(afterReturn.at(-1)?.input).toEqual({ workspace: setup.workspace });
  });
});

describe("worker re-enrollment", () => {
  async function mintReenrollment(setup: KeyedTeam, workerId: string) {
    return setup.owner.caller.workers.createReenrollment({
      workspace: setup.workspace,
      workerId,
    });
  }

  async function completeWith(
    bundle: { enrollmentId: string; token: string },
    machine: MachineKey,
    requestId: string,
  ) {
    const challenge = await anonymous.worker.auth.challenge({
      kind: "enroll",
      enrollmentId: bundle.enrollmentId,
      requestId,
      publicKey: machine.publicKey,
    });
    return anonymous.worker.auth.complete({
      challengeId: challenge.challengeId,
      proof: await machine.prove(challenge.challengeId),
      token: bundle.token,
    });
  }

  test("minting is owner-only and needs an active Worker of the workspace", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    await expect(
      setup.member.caller.workers.createReenrollment({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      setup.stranger.caller.workers.createReenrollment({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      anonymous.workers.createReenrollment({ workspace: setup.workspace, workerId: worker.id }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(mintReenrollment(setup, crypto.randomUUID())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // A Worker of another workspace is not this workspace's to re-enroll.
    const outsider = await keyedTeam();
    const foreign = await enroll(outsider);
    await expect(mintReenrollment(setup, foreign.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // Revoked Workers stay revoked for good.
    const revoked = await enroll(setup, "Doomed");
    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: revoked.id });
    await expect(mintReenrollment(setup, revoked.id)).rejects.toMatchObject({ code: "NOT_FOUND" });

    // The key-epoch gate matches `createEnrollment`.
    const { id: keyless } = await setup.owner.caller.workspaces.create();
    await expect(
      setup.owner.caller.workers.createReenrollment({ workspace: keyless, workerId: worker.id }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  test("a fresh key rotates the Worker in place; old-key tokens die and retries are idempotent", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    await setup.owner.caller.workers.setGatewayAccess({
      workspace: setup.workspace,
      workerId: worker.id,
      enabled: true,
    });
    const gatewayKey = await worker.caller.worker.mintGatewayKey();

    const bundle = await mintReenrollment(setup, worker.id);
    const key = await machineKey();
    const requestId = crypto.randomUUID();
    const identity = await completeWith(bundle, key, requestId);
    if (!("workerId" in identity)) throw new Error("Expected an identity");
    expect(identity).toMatchObject({
      workerId: worker.id,
      workspaceId: setup.workspace,
      identityEpoch: 2,
    });
    expect(identity.keyId).not.toBe(worker.keyId);

    // The same key and request id retried returns the rotated identity without rotating again.
    expect(await completeWith(bundle, key, requestId)).toEqual(identity);
    await expect(
      setup.owner.caller.workers.revokeEnrollment({
        workspace: setup.workspace,
        enrollmentId: bundle.enrollmentId,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await setup.owner.caller.workers.list({ workspace: setup.workspace })).toMatchObject([
      { workerId: worker.id, status: "active", identityEpoch: 2, gateway: { access: "pending" } },
    ]);
    const [row] = await db
      .select({ keyId: workersTable.keyId, gatewayKeyId: workersTable.gatewayKeyId })
      .from(workersTable)
      .where(eq(workersTable.id, worker.id));
    expect(row?.keyId).toBe(identity.keyId);
    expect(row?.gatewayKeyId).toBeNull();
    const [revokedKey] = await db
      .select({ revokedAt: apiKeys.revokedAt })
      .from(apiKeys)
      .where(eq(apiKeys.id, gatewayKey.keyId));
    expect(revokedKey?.revokedAt).not.toBeNull();

    // Proofs and tokens under the previous key stop working at the epoch bump.
    await expect(worker.caller.worker.current()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      accessToken(
        { workerId: worker.id, keyId: worker.keyId, workspaceId: setup.workspace },
        worker.key,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const token = await accessToken(identity, key);
    const rotated = await workerCaller(token);
    expect(await rotated.worker.current()).toMatchObject({
      workerId: worker.id,
      identityEpoch: 2,
    });
    // Gateway access survives as `pending`: the rotated Worker mints its fresh key itself.
    expect((await rotated.worker.mintGatewayKey()).keyId).not.toBe(gatewayKey.keyId);
  });

  test("a different key cannot complete a finished re-enrollment", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    const bundle = await mintReenrollment(setup, worker.id);
    const key = await machineKey();
    const requestId = crypto.randomUUID();
    const identity = await completeWith(bundle, key, requestId);
    if (!("workerId" in identity)) throw new Error("Expected an identity");

    const impostor = await machineKey();
    await expect(completeWith(bundle, impostor, requestId)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(completeWith(bundle, impostor, crypto.randomUUID())).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(accessToken(identity, impostor)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await setup.owner.caller.workers.list({ workspace: setup.workspace })).toMatchObject([
      { workerId: worker.id, identityEpoch: 2 },
    ]);
  });

  test("expired and revoked re-enrollment codes refuse without touching the Worker", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);

    const expired = await mintReenrollment(setup, worker.id);
    await db
      .update(workerEnrollments)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(workerEnrollments.id, expired.enrollmentId));
    await expect(
      completeWith(expired, await machineKey(), crypto.randomUUID()),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    const revoked = await mintReenrollment(setup, worker.id);
    await setup.owner.caller.workers.revokeEnrollment({
      workspace: setup.workspace,
      enrollmentId: revoked.enrollmentId,
    });
    await expect(
      completeWith(revoked, await machineKey(), crypto.randomUUID()),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    expect(await setup.owner.caller.workers.list({ workspace: setup.workspace })).toMatchObject([
      { workerId: worker.id, identityEpoch: 1 },
    ]);
    expect(await worker.caller.worker.current()).toMatchObject({ identityEpoch: 1 });
  });

  test("a code bound across workspaces cannot rotate another workspace's Worker", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    const other = await keyedTeam();

    // No procedure mints this row; inserted by hand to prove completion itself refuses it.
    const token = toBase64Url(randomBytes(32));
    const enrollmentId = crypto.randomUUID();
    await db.insert(workerEnrollments).values({
      id: enrollmentId,
      workspaceId: other.workspace,
      kind: "reenroll",
      tokenHash: (await tokenDigest(token))!,
      name: "Laptop",
      expiresAt: new Date(Date.now() + 600_000),
      workerId: worker.id,
    });
    await expect(
      completeWith({ enrollmentId, token }, await machineKey(), crypto.randomUUID()),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await setup.owner.caller.workers.list({ workspace: setup.workspace })).toMatchObject([
      { workerId: worker.id, identityEpoch: 1 },
    ]);
    expect(await worker.caller.worker.current()).toMatchObject({ identityEpoch: 1 });
  });
});

describe("Worker keys and pairing", () => {
  test("a setup-code pairing binds to the Worker its enrollment produced", async () => {
    const setup = await keyedTeam();
    const pairingId = randomKeyId();
    const bundle = await setup.owner.caller.workers.createEnrollment({
      workspace: setup.workspace,
      name: "Laptop",
    });
    await setup.owner.caller.e2ee.createWorkerPairing({
      workspace: setup.workspace,
      pairingId,
      sealedSecret: fakeSealedKey(),
      target: { kind: "enrollment", enrollmentId: bundle.enrollmentId },
    });
    // Another Worker of the workspace cannot use that pairing.
    const other = await enroll(setup, "Other");
    await expect(publishKeys(other, pairingId)).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const key = await machineKey();
    const challenge = await anonymous.worker.auth.challenge({
      kind: "enroll",
      enrollmentId: bundle.enrollmentId,
      requestId: crypto.randomUUID(),
      publicKey: key.publicKey,
    });
    const identity = await anonymous.worker.auth.complete({
      challengeId: challenge.challengeId,
      proof: await key.prove(challenge.challengeId),
      token: bundle.token,
    });
    if (!("workerId" in identity)) throw new Error("Expected an identity");
    const token = await accessToken(identity, key);
    const worker: TestWorker = {
      id: identity.workerId,
      keyId: identity.keyId,
      workspaceId: identity.workspaceId,
      key,
      token,
      caller: await workerCaller(token),
    };
    const { input, rosterEntry } = await publishKeys(worker, pairingId);
    // An identical retry is a no-op; a different key set under the same key id is refused.
    await worker.caller.worker.publishKeys(input);
    await expect(
      worker.caller.worker.publishKeys({ ...input, pairingMac: toBase64Url(randomBytes(32)) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(
      await setup.owner.caller.e2ee.workerPairings({ workspace: setup.workspace }),
    ).toMatchObject([{ pairingId, workerId: worker.id }]);
    expect(await setup.member.caller.e2ee.workerKeys({ workspace: setup.workspace })).toMatchObject(
      [{ workerId: worker.id, keyId: rosterEntry.keyId, pairingId }],
    );
    await expect(
      setup.member.caller.e2ee.workerPairings({ workspace: setup.workspace }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      setup.stranger.caller.e2ee.workerKeys({ workspace: setup.workspace }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("rosters certify only active Workers with their current keys; certification drops the pairing", async () => {
    const setup = await keyedTeam();
    const members = [setup.member.identity, setup.other.identity];
    const worker = await enroll(setup);
    const pairingId = randomKeyId();
    await setup.owner.caller.e2ee.createWorkerPairing({
      workspace: setup.workspace,
      pairingId,
      sealedSecret: fakeSealedKey(),
      target: { kind: "worker", workerId: worker.id },
    });
    const { rosterEntry } = await publishKeys(worker, pairingId);
    const publish = async (workers: unknown[]) =>
      setup.owner.caller.e2ee.publishRoster({
        workspace: setup.workspace,
        roster: await setup.workspaceKeys.roster(members, { workers }),
      });

    await expect(publish([{ ...rosterEntry, fingerprint: "nope" }])).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(publish([{ ...rosterEntry, workerId: "unknown" }])).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await publish([rosterEntry]);
    const pairings = await db
      .select()
      .from(e2eeWorkerPairings)
      .where(eq(e2eeWorkerPairings.pairingId, pairingId));
    expect(pairings).toHaveLength(0);

    const trust = await worker.caller.worker.trustState();
    expect(trust.epochs).toMatchObject([{ epoch: 1 }]);
    const body = JSON.parse(new TextDecoder().decode(fromBase64Url(trust.roster!.body)));
    expect(body.workers).toEqual([rosterEntry]);

    // Revocation deletes the keys: the Worker cannot be listed again.
    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id });
    await expect(publish([rosterEntry])).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await setup.owner.caller.e2ee.workerKeys({ workspace: setup.workspace })).toEqual([]);
  });

  test("identities resolve only users of the Worker's workspace", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    const outsider = await keyedTeam();
    expect(
      await worker.caller.worker.identities({
        keyIds: [setup.member.identity.keyId, outsider.owner.identity.keyId],
      }),
    ).toMatchObject([{ userId: setup.member.id, status: "active" }, null]);
  });
});

describe("Project folders and chat selection", () => {
  test("owner-set folders pick the chat directory; members see no folders", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium" });
    const { id: project } = await setup.owner.caller.projects.create({
      workspace: setup.workspace,
    });

    await expect(
      setup.member.caller.projects.setWorkerFolders({
        workspace: setup.workspace,
        project,
        folders: [{ workerId: worker.id, directory: "/srv/app" }],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      setup.owner.caller.projects.setWorkerFolders({
        workspace: setup.workspace,
        project,
        folders: [{ workerId: worker.id, directory: "/srv/app" }],
        defaultWorkerId: "unknown",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await setup.owner.caller.projects.setWorkerFolders({
      workspace: setup.workspace,
      project,
      folders: [{ workerId: worker.id, directory: "/srv/app" }],
      defaultWorkerId: worker.id,
    });
    expect(await setup.owner.caller.projects.list({ workspace: setup.workspace })).toMatchObject([
      {
        id: project,
        folders: [{ workerId: worker.id, directory: "/srv/app" }],
        defaultWorkerId: worker.id,
      },
    ]);
    expect(await setup.member.caller.projects.list({ workspace: setup.workspace })).toMatchObject([
      { id: project, folders: [], defaultWorkerId: null },
    ]);

    const chat = await createKeyedChat(setup, setup.owner, "workspace");
    await setup.owner.caller.chats.setWorker({
      chatId: chat.id,
      selection: { workerId: worker.id, tools: ["read", "bash"] },
    });
    expect((await setup.owner.caller.chats.get({ chatId: chat.id })).worker).toEqual({
      workerId: worker.id,
      directory: "/tmp/radium",
      tools: ["read", "bash"],
    });

    await setup.owner.caller.chats.setProject({ chatId: chat.id, project });
    expect((await setup.member.caller.chats.get({ chatId: chat.id })).worker).toMatchObject({
      directory: "/srv/app",
    });
    // Workspace chats are managed by the owner too, but Worker configuration stays owner-only.
    const memberChat = await createKeyedChat(setup, setup.member, "workspace");
    await expect(
      setup.member.caller.chats.setWorker({
        chatId: memberChat.id,
        selection: { workerId: worker.id, tools: ["read"] },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("a grant attaches only to the selection it was signed for", async () => {
    const setup = await keyedTeam();
    const worker = await enroll(setup);
    await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium" });
    const chat = await createKeyedChat(setup, setup.owner, "personal");
    await setup.owner.caller.chats.setWorker({
      chatId: chat.id,
      selection: { workerId: worker.id, tools: ["read", "edit"] },
    });
    const grant = {
      tools: ["read" as const],
      issuedAt: Date.now(),
      signature: toBase64Url(randomBytes(64)),
      signerKeyId: setup.owner.identity.keyId,
    };

    await expect(
      setup.owner.caller.chats.setWorkerGrant({
        chatId: chat.id,
        workerId: worker.id,
        directory: "/elsewhere",
        grant,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await setup.owner.caller.chats.setWorkerGrant({
      chatId: chat.id,
      workerId: worker.id,
      directory: "/tmp/radium",
      grant,
    });
    // Grants only move forward.
    await expect(
      setup.owner.caller.chats.setWorkerGrant({
        chatId: chat.id,
        workerId: worker.id,
        directory: "/tmp/radium",
        grant,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await setup.owner.caller.chats.get({ chatId: chat.id })).worker?.grant).toEqual(grant);

    // Toggling a tool the grant does not cover keeps it; dropping Read drops it.
    await setup.owner.caller.chats.setWorker({
      chatId: chat.id,
      selection: { workerId: worker.id, tools: ["read", "bash"] },
    });
    expect((await setup.owner.caller.chats.get({ chatId: chat.id })).worker?.grant).toEqual(grant);
    await setup.owner.caller.chats.setWorker({
      chatId: chat.id,
      selection: { workerId: worker.id, tools: ["bash"] },
    });
    expect((await setup.owner.caller.chats.get({ chatId: chat.id })).worker?.grant).toBeUndefined();
  });
});

test("Skills applyChanges uses separate Worker queues and preserves partial success without a chat", async () => {
  const setup = await keyedTeam();
  const { workspace, owner, member, other } = setup;
  const first = await certifiedWorker(setup);
  const second = await enroll(setup, "Desktop");
  const pairingId = randomKeyId();
  await owner.caller.e2ee.createWorkerPairing({
    workspace,
    pairingId,
    sealedSecret: fakeSealedKey(),
    target: { kind: "worker", workerId: second.id },
  });
  const keys = await publishKeys(second, pairingId);
  await owner.caller.e2ee.publishRoster({
    workspace,
    roster: await setup.workspaceKeys.roster([member.identity, other.identity], {
      workers: [first.keys.rosterEntry, keys.rosterEntry],
    }),
  });
  const directory = "/tmp/radium";
  const permissions = await Promise.all(
    [first, second].map(async (worker) => {
      await worker.caller.worker.reportPresence({ tempDirectory: directory });
      const request = {
        v: 1 as const,
        workspaceId: workspace,
        workerId: worker.id,
        directory,
        issuedAt: Date.now(),
        requestId: crypto.randomUUID(),
        input: JSON.stringify({ tool: "install_skill", scope: "user", source: "owner/demo" }),
      };
      return {
        ...request,
        signerKeyId: owner.identity.keyId,
        signature: toBase64Url(
          await sign(owner.identity.signingSeed, skillSettingsStatement(request)),
        ),
      };
    }),
  );
  await expect(member.caller.skills.applyChanges({ workspace, permissions })).rejects.toMatchObject(
    { code: "FORBIDDEN" },
  );
  await clearPresence(services.ports.kv, second.id);
  const link = downlink(first.token);
  try {
    await link.ready;
    const pending = owner.caller.skills.applyChanges({ workspace, permissions });
    await link.until(() => link.notices.includes("tasks"));
    const queue = first.caller.worker.skillTasks;
    const [task] = await queue.assigned();
    if (!task) throw new Error("No Settings task");
    const claim = { taskId: task.id, claimId: crypto.randomUUID() };
    expect(await second.caller.worker.skillTasks.claim(claim)).toBeNull();
    expect(await queue.claim(claim)).toEqual({ revision: 1 });
    expect(await queue.claim(claim)).toBeNull();
    const recipient = await openRequestRecipient(
      first.keys.encryptionSeed,
      fromBase64Url(task.encapsulated),
    );
    const aad = { workspaceId: workspace, workerId: first.id, requestId: task.requestId };
    const plaintext = unpad(
      await recipient.open(
        fromBase64Url(task.request),
        buildAad(skillSettingsAad({ ...aad, field: "request" })),
      ),
    );
    const request = sealedSkillSettingsSchema.parse(
      JSON.parse(new TextDecoder().decode(plaintext)),
    );
    expect(request.installArgs).toContain("universal");
    const result = await sealSym({
      key: recipient.responseKey,
      keyRef: randomBytes(16),
      aad: skillSettingsAad({ ...aad, field: "result" }),
      plaintext: utf8(
        JSON.stringify({
          ok: true,
          tool: "install_skill",
          names: ["demo"],
          output: "private output",
        }),
      ),
    });
    const completion = { ...claim, ok: true, result: toBase64Url(result) };
    expect(await queue.complete(completion)).toEqual({ status: "completed" });
    expect(await queue.complete(completion)).toEqual({ status: "discarded" });
    expect(await pending).toEqual([
      { workerId: first.id, ok: true, names: ["demo"] },
      { workerId: second.id, ok: false, code: "WORKER_OFFLINE" },
    ]);
    expect(await first.caller.worker.tasks.assigned({ status: "sent" })).toEqual([]);
  } finally {
    link.close();
  }
});

describe("sealed tasks", () => {
  /** A keyed chat of the owner with a certified Worker selected for Read and a signed grant. */
  async function readyChat() {
    const setup = await keyedTeam();
    const worker = await certifiedWorker(setup);
    await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium" });
    const chat = await createKeyedChat(setup, setup.owner, "personal");
    await setup.owner.caller.chats.setWorker({
      chatId: chat.id,
      selection: { workerId: worker.id, tools: ["read", "bash"] },
    });
    await setup.owner.caller.chats.setWorkerGrant({
      chatId: chat.id,
      workerId: worker.id,
      directory: "/tmp/radium",
      grant: {
        tools: ["read"],
        issuedAt: Date.now(),
        signature: toBase64Url(randomBytes(64)),
        signerKeyId: setup.owner.identity.keyId,
      },
    });
    // The Worker's socket: dispatches arrive as `tasks` notices.
    const link = downlink(worker.token);
    await link.ready;
    return { setup, worker, chat, link };
  }

  async function chatTools(setup: KeyedTeam, chatId: string, userId: string) {
    const services = await getTestServices();
    const access = await authorizeChat(services.ports.db, chatId, userId);
    if (!access) throw new Error("Chat not visible");
    return buildWorkerChatTools(
      { ...services.ports, authSecret: services.env.BETTER_AUTH_SECRET },
      { chat: access.chat, workspace: access.workspace, userId, approvals: new Map() },
    );
  }

  /** The oldest sent task, once the downlink announced one. */
  async function nextTask(
    worker: Awaited<ReturnType<typeof certifiedWorker>>,
    link: ReturnType<typeof downlink>,
  ) {
    await link.until(() => link.notices.includes("tasks"));
    const [task] = await worker.caller.worker.tasks.assigned({ status: "sent" });
    if (!task) throw new Error("No task was dispatched");
    return task;
  }

  /**
   * One Worker loop step as `packages/worker/src/tasks.ts` runs it: claim the announced task,
   * open the sealed request with the Worker's key, answer with `output` sealed to the request key.
   */
  async function serveOneTask(
    worker: Awaited<ReturnType<typeof certifiedWorker>>,
    link: ReturnType<typeof downlink>,
    answer: (request: Record<string, unknown>) => unknown,
  ) {
    const task = await nextTask(worker, link);
    const claimId = crypto.randomUUID();
    const claim = await worker.caller.worker.tasks.claim({ taskId: task.id, claimId });
    if (!claim) throw new Error("Task not claimable");
    expect(await worker.caller.worker.tasks.claim({ taskId: task.id, claimId })).toEqual(claim);
    expect(
      await worker.caller.worker.tasks.claim({ taskId: task.id, claimId: "someone-else" }),
    ).toBeNull();

    const aad = { workspaceId: task.workspaceId, chatId: task.chatId, requestId: task.requestId };
    const recipient = await openRequestRecipient(
      worker.keys.encryptionSeed,
      fromBase64Url(task.encapsulated),
    );
    const request = JSON.parse(
      new TextDecoder().decode(
        unpad(
          await recipient.open(
            fromBase64Url(task.request),
            buildAad(workerTaskAad({ ...aad, field: "request" })),
          ),
        ),
      ),
    ) as Record<string, unknown>;
    const result = await sealSym({
      key: recipient.responseKey,
      keyRef: randomBytes(16),
      plaintext: utf8(JSON.stringify(answer(request))),
      aad: workerTaskAad({ ...aad, field: "result" }),
    });
    const completion = {
      taskId: task.id,
      claimId,
      expectedRevision: claim.revision,
      ok: true,
      result: toBase64Url(result),
      receipt: toBase64Url(randomBytes(300)),
    };
    expect(await worker.caller.worker.tasks.complete(completion)).toEqual({ status: "completed" });
    expect(await worker.caller.worker.tasks.complete(completion)).toEqual({
      status: "acknowledged",
    });
    return { task, request, completion };
  }

  /** Runs a tool as the AI SDK does; `ToolSet` erases its input type. */
  function runTool(
    tools: ToolSet,
    name: string,
    input: unknown,
    options: { toolCallId: string; abortSignal?: AbortSignal },
  ): Promise<unknown> {
    const execute = tools[name]?.execute as
      | ((input: unknown, options: unknown) => Promise<unknown>)
      | undefined;
    if (!execute) throw new Error(`No ${name} tool`);
    return execute(input, { messages: [], ...options });
  }

  test("a Read runs sealed end to end and a replayed stage is never queued again", async () => {
    const { setup, worker, chat, link } = await readyChat();
    const { tools } = await chatTools(setup, chat.id, setup.owner.id);
    const options = { toolCallId: "call-1" };

    const [output, served] = await Promise.all([
      runTool(tools, "worker_read", { path: "README.md" }, options),
      serveOneTask(worker, link, () => ({
        ok: true,
        output: JSON.stringify({ ok: true, text: "hello" }),
      })),
    ]);
    expect(output).toEqual({ ok: true, text: "hello" });
    expect(served.request).toMatchObject({
      v: 1,
      workspaceId: setup.workspace,
      chatId: chat.id,
      workerId: worker.id,
      directory: "/tmp/radium",
      tool: "read",
      stage: "read",
      toolCallId: "call-1",
      authorization: { kind: "grant", tools: ["read"] },
      receipt: { e2eeId: expect.any(String), epoch: 2, scope: "personal", members: [] },
    });

    expect(await runTool(tools, "worker_read", { path: "README.md" }, options)).toMatchObject({
      code: "WORKER_ALREADY_EXECUTED",
    });
    // Receipts outlive pruned tasks.
    await db
      .update(workerTasks)
      .set({ terminalAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(workerTasks.id, served.task.id));
    expect(await pruneWorkerTasks(db)).toBeGreaterThanOrEqual(1);
    expect(await worker.caller.worker.tasks.complete(served.completion)).toEqual({
      status: "acknowledged",
    });
    const [call] = await db
      .select()
      .from(workerChatCalls)
      .where(and(eq(workerChatCalls.chatId, chat.id), eq(workerChatCalls.toolCallId, "call-1")));
    expect(call).toMatchObject({ stage: "read", receiptEpoch: 2, completionRevision: 2 });
    link.close();
  });

  test("Bash without the user's signature, other users' turns and revoked Workers dispatch nothing", async () => {
    const { setup, worker, chat, link } = await readyChat();
    const { tools, toolApproval, approvalSecret } = await chatTools(setup, chat.id, setup.owner.id);
    expect(toolApproval).toEqual({ worker_bash: "user-approval" });
    expect(approvalSecret).toBeInstanceOf(Uint8Array);
    expect(
      await runTool(tools, "worker_bash", { command: "ls", timeout: 30 }, { toolCallId: "call-2" }),
    ).toMatchObject({ code: "WORKER_APPROVAL_UNSIGNED" });

    const shared = await createKeyedChat(setup, setup.owner, "workspace");
    await setup.owner.caller.chats.setWorker({
      chatId: shared.id,
      selection: { workerId: worker.id, tools: ["read"] },
    });
    expect((await chatTools(setup, shared.id, setup.member.id)).tools).toEqual({});

    // Revocation closes the Worker's socket on every process and cuts its next call.
    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id });
    await link.until(() => link.closes.includes(WORKER_SOCKET_CLOSE_CODE));
    link.close();
    const revoked = await chatTools(setup, chat.id, setup.owner.id);
    expect(
      await runTool(revoked.tools, "worker_read", { path: "a" }, { toolCallId: "call-3" }),
    ).toMatchObject({ code: "WORKER_REVOKED" });
    await expect(worker.caller.worker.tasks.assigned({ status: "sent" })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(await db.select().from(workerTasks).where(eq(workerTasks.chatId, chat.id))).toHaveLength(
      0,
    );
  });

  test("a Worker sees and completes only its own tasks", async () => {
    const { setup, worker, chat, link } = await readyChat();
    const other = await enroll(setup, "Other");
    const { tools } = await chatTools(setup, chat.id, setup.owner.id);
    const abort = new AbortController();
    const pending = runTool(
      tools,
      "worker_read",
      { path: "a" },
      { toolCallId: "call-4", abortSignal: abort.signal },
    );
    const task = await nextTask(worker, link);
    expect(await other.caller.worker.tasks.assigned({ status: "sent" })).toEqual([]);
    expect(await other.caller.worker.tasks.claim({ taskId: task.id, claimId: "x" })).toBeNull();
    // Waiting stops on abort; the task stays for the Worker, nothing is retried.
    abort.abort();
    expect(await pending).toMatchObject({ code: "WORKER_OUTCOME_UNKNOWN" });
    expect(await worker.caller.worker.tasks.assigned({ status: "sent" })).toHaveLength(1);
    link.close();
  });

  test("a re-enrolled and re-paired Worker still runs sealed tasks for chats bound to it", async () => {
    const { setup, worker, chat, link } = await readyChat();

    // Rotate the machine key, then publish fresh E2EE keys from a pairing targeted at the same
    // Worker and certify them, exactly as `worker setup` after a re-enrollment code does.
    const bundle = await setup.owner.caller.workers.createReenrollment({
      workspace: setup.workspace,
      workerId: worker.id,
    });
    const key = await machineKey();
    const challenge = await anonymous.worker.auth.challenge({
      kind: "enroll",
      enrollmentId: bundle.enrollmentId,
      requestId: crypto.randomUUID(),
      publicKey: key.publicKey,
    });
    const identity = await anonymous.worker.auth.complete({
      challengeId: challenge.challengeId,
      proof: await key.prove(challenge.challengeId),
      token: bundle.token,
    });
    if (!("workerId" in identity)) throw new Error("Expected an identity");
    expect(identity).toMatchObject({ workerId: worker.id, identityEpoch: 2 });
    link.close();

    const token = await accessToken(identity, key);
    const pairingId = randomKeyId();
    await setup.owner.caller.e2ee.createWorkerPairing({
      workspace: setup.workspace,
      pairingId,
      sealedSecret: fakeSealedKey(),
      target: { kind: "worker", workerId: worker.id },
    });
    const keys = await publishKeys(
      {
        id: identity.workerId,
        keyId: identity.keyId,
        workspaceId: identity.workspaceId,
        key,
        token,
        caller: await workerCaller(token),
      },
      pairingId,
    );
    await setup.owner.caller.e2ee.publishRoster({
      workspace: setup.workspace,
      roster: await setup.workspaceKeys.roster([setup.member.identity, setup.other.identity], {
        workers: [keys.rosterEntry],
      }),
    });
    const reenrolled = {
      id: identity.workerId,
      keyId: identity.keyId,
      workspaceId: identity.workspaceId,
      key,
      token,
      caller: await workerCaller(token),
      enrollmentId: bundle.enrollmentId,
      keys,
    };
    const renewed = downlink(token);
    await renewed.ready;

    // The chat was bound to this Worker ID before rotation and runs against the new keys.
    const { tools } = await chatTools(setup, chat.id, setup.owner.id);
    const [output, served] = await Promise.all([
      runTool(tools, "worker_read", { path: "README.md" }, { toolCallId: "call-reenrolled" }),
      serveOneTask(reenrolled, renewed, () => ({
        ok: true,
        output: JSON.stringify({ ok: true, text: "again" }),
      })),
    ]);
    expect(output).toEqual({ ok: true, text: "again" });
    expect(served.request).toMatchObject({
      workerId: worker.id,
      directory: "/tmp/radium",
      tool: "read",
      toolCallId: "call-reenrolled",
    });
    renewed.close();
  });
});
