import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createTRPCClient, createWSClient, wsLink } from "@trpc/client";
import crossws from "crossws/adapters/bun";
import type { LocalAiCommandKind } from "contracts/local-ai/contract";
import { localAiLoadedKey } from "contracts/local-ai/contract";
import { eq } from "drizzle-orm";
import {
  CAPSULE_BYTES,
  localAiCommandStatement,
  randomBytes,
  sign,
  toBase64Url,
} from "radium-crypto";

import {
  localAiOperationNotificationBody,
  notificationCategory,
  notificationPath,
  notificationTitle,
} from "contracts/notifications/contract";

import { localAiCommands } from "agent-runtime/db/schema/local-ai";
import type { WorkerNotice } from "agent-runtime/workers/downlink";
import { workspaceProviders } from "gateway/db/schema/gateway";
import { notifications } from "observability/db/schema/notifications";
import type { LiveEvent } from "platform/live/subscription";
import { createContext } from "platform/trpc/context";
import { createTRPCWebSocketHooks } from "platform/trpc/ws-bridge";
import { trackSocketLifecycle, type Services } from "../http/services";
import { getTestServices } from "../test/auth";
import { type ChatTestUser, keyedTeam } from "../test/chats";
import { certifiedWorker } from "../test/workers";
import { appRouter, type AppRouter } from "../trpc/router";

let services: Services;
/** The slice of the Bun server this suite uses: its port and forced shutdown. */
type TestServer = { port: number | undefined; stop: (closeActive?: boolean) => Promise<void> };

let server: TestServer;

beforeAll(async () => {
  services = await getTestServices();

  // `/api/ws` as `src/http/ws.ts` serves it, for the downlink subscription below.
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
 * The Worker's downlink over its socket, as `workers.test.ts` subscribes to it: notices received,
 * with `until` resolving once a condition holds.
 */
function downlink(token: string) {
  const notices: WorkerNotice[] = [];
  const waiters = new Set<() => void>();
  const changed = () => {
    for (const waiter of waiters) waiter();
  };
  const socket = createWSClient({
    url: `ws://localhost:${server.port}/api/ws`,
    connectionParams: () => ({ token }),
    retryDelayMs: () => 20,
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
    until,
    ready: until(() => synced),
    close() {
      subscription.unsubscribe();
      void socket.close();
    },
  };
}

/** A keyed team with a certified (enrolled, paired, roster-listed) Worker. */
async function localTeam() {
  const setup = await keyedTeam();
  const worker = await certifiedWorker(setup);
  return { setup, worker };
}

/** A command sealed (random bytes: the server never opens it) and signed by `user`. */
async function signedCommand(
  user: ChatTestUser,
  input: { workspaceId: string; workerId: string; kind: LocalAiCommandKind },
  clientId: string = crypto.randomUUID(),
) {
  const payload = randomBytes(CAPSULE_BYTES + 64);
  const signature = await sign(
    user.identity.signingSeed,
    localAiCommandStatement({ ...input, clientId, payload }),
  );
  return {
    clientId,
    payload: toBase64Url(payload),
    signature: toBase64Url(signature),
    signerKeyId: user.identity.keyId,
  };
}

describe("local-ai commands", () => {
  test("owner queues a signed command the Worker claims once; members and bad signatures are refused", async () => {
    const { setup, worker } = await localTeam();
    const link = downlink(worker.token);
    await link.ready;

    // A member is not the owner: refused before anything is stored.
    await expect(
      setup.member.caller.workers.localAi.queue({
        workspace: setup.workspace,
        workerId: worker.id,
        kind: "pull",
        signed: await signedCommand(setup.member, {
          workspaceId: setup.workspace,
          workerId: worker.id,
          kind: "pull",
        }),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // A signature that does not verify over the statement: refused, nothing stored.
    const forged = await signedCommand(setup.owner, {
      workspaceId: setup.workspace,
      workerId: worker.id,
      kind: "pull",
    });
    await expect(
      setup.owner.caller.workers.localAi.queue({
        workspace: setup.workspace,
        workerId: worker.id,
        kind: "pull",
        signed: { ...forged, signature: toBase64Url(randomBytes(64)) },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Invalid signature." });
    expect(
      await services.ports.db
        .select()
        .from(localAiCommands)
        .where(eq(localAiCommands.workerId, worker.id)),
    ).toEqual([]);

    const signed = await signedCommand(setup.owner, {
      workspaceId: setup.workspace,
      workerId: worker.id,
      kind: "pull",
    });
    const queued = await setup.owner.caller.workers.localAi.queue({
      workspace: setup.workspace,
      workerId: worker.id,
      kind: "pull",
      engine: "ollama",
      signed,
    });
    expect(queued).toMatchObject({ created: true });
    const { id: commandId } = queued;
    expect(
      await setup.owner.caller.workers.localAi.queue({
        workspace: setup.workspace,
        workerId: worker.id,
        kind: "pull",
        engine: "ollama",
        signed,
      }),
    ).toEqual({ id: commandId, created: false });
    await link.until(() => link.notices.includes("local-ai"));
    link.close();

    // No report yet: active Worker reads as stale with no state.
    expect(await setup.owner.caller.workers.localAi.state({ workspace: setup.workspace })).toEqual([
      { workerId: worker.id, observedAt: null, stale: true, report: null },
    ]);

    const assigned = await worker.caller.worker.localAi.commands();
    expect(assigned).toMatchObject([{ id: commandId, clientId: signed.clientId, kind: "pull" }]);
    const claim = await worker.caller.worker.localAi.claim({ commandId });
    expect(claim).toMatchObject({
      commandId,
      kind: "pull",
      clientId: signed.clientId,
      signed: {
        clientId: signed.clientId,
        payload: signed.payload,
        signature: signed.signature,
        signerKeyId: setup.owner.identity.keyId,
      },
    });
    expect(await worker.caller.worker.localAi.claim({ commandId })).toBeNull();
    const [row] = await services.ports.db
      .select()
      .from(localAiCommands)
      .where(eq(localAiCommands.id, commandId));
    expect(row).toMatchObject({ status: "claimed", payload: null, signature: null });

    await worker.caller.worker.localAi.finish({ commandId, status: "done" });
    await worker.caller.worker.localAi.finish({ commandId, status: "done" });
    await expect(
      worker.caller.worker.localAi.finish({
        commandId,
        status: "failed",
        error: "LOCAL_AI_FAILED",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(
      await setup.owner.caller.workers.localAi.commands({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).toMatchObject([
      {
        id: commandId,
        clientId: signed.clientId,
        kind: "pull",
        engine: "ollama",
        status: "done",
        errorCode: null,
        detail: null,
        byUserId: setup.owner.id,
      },
    ]);
  });

  test("owner queues a signed refresh the Worker claims once and receipts done", async () => {
    const { setup, worker } = await localTeam();
    const link = downlink(worker.token);
    await link.ready;

    const signed = await signedCommand(setup.owner, {
      workspaceId: setup.workspace,
      workerId: worker.id,
      kind: "refresh",
    });
    // No engine hint: refresh spans every engine on the Worker.
    const queued = await setup.owner.caller.workers.localAi.queue({
      workspace: setup.workspace,
      workerId: worker.id,
      kind: "refresh",
      signed,
    });
    expect(queued).toMatchObject({ created: true });
    const { id: commandId } = queued;
    await link.until(() => link.notices.includes("local-ai"));
    link.close();

    const claim = await worker.caller.worker.localAi.claim({ commandId });
    expect(claim).toMatchObject({ commandId, kind: "refresh", clientId: signed.clientId });
    expect(await worker.caller.worker.localAi.claim({ commandId })).toBeNull();

    await worker.caller.worker.localAi.finish({ commandId, status: "done" });
    expect(
      await setup.owner.caller.workers.localAi.commands({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).toMatchObject([
      { id: commandId, clientId: signed.clientId, kind: "refresh", engine: null, status: "done" },
    ]);
  });

  test("a failed receipt stores the bounded engine excerpt and the owner reads it back", async () => {
    const { setup, worker } = await localTeam();
    const { id: commandId } = await setup.owner.caller.workers.localAi.queue({
      workspace: setup.workspace,
      workerId: worker.id,
      kind: "load",
      signed: await signedCommand(setup.owner, {
        workspaceId: setup.workspace,
        workerId: worker.id,
        kind: "load",
      }),
    });
    await worker.caller.worker.localAi.claim({ commandId });

    // Oversized excerpts are refused by the wire schema before anything is stored.
    await expect(
      worker.caller.worker.localAi.finish({
        commandId,
        status: "failed",
        error: "LOCAL_AI_FAILED",
        detail: Array.from({ length: 49 }, () => "line"),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const detail = ["unknown architecture 'deepseek2-ocr': not supported by this llama.cpp build"];
    await worker.caller.worker.localAi.finish({
      commandId,
      status: "failed",
      error: "LOCAL_AI_FAILED",
      detail,
    });

    expect(
      await setup.owner.caller.workers.localAi.commands({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).toMatchObject([{ id: commandId, status: "failed", errorCode: "LOCAL_AI_FAILED", detail }]);
    const [row] = await services.ports.db
      .select()
      .from(localAiCommands)
      .where(eq(localAiCommands.id, commandId));
    expect(row?.errorDetail).toEqual(detail);
  });

  test("recovery fails claimed commands and never replays them", async () => {
    const { setup, worker } = await localTeam();
    const { id: commandId } = await setup.owner.caller.workers.localAi.queue({
      workspace: setup.workspace,
      workerId: worker.id,
      kind: "load",
      signed: await signedCommand(setup.owner, {
        workspaceId: setup.workspace,
        workerId: worker.id,
        kind: "load",
      }),
    });
    await worker.caller.worker.localAi.claim({ commandId });
    expect(await worker.caller.worker.localAi.recover()).toEqual({ failed: 1 });
    expect(await worker.caller.worker.localAi.recover()).toEqual({ failed: 0 });
    expect(await worker.caller.worker.localAi.claim({ commandId })).toBeNull();

    const [row] = await services.ports.db
      .select()
      .from(localAiCommands)
      .where(eq(localAiCommands.id, commandId));
    expect(row).toMatchObject({ status: "failed", errorCode: "LOCAL_AI_FAILED" });
    expect(
      await setup.owner.caller.workers.localAi.commands({
        workspace: setup.workspace,
        workerId: worker.id,
      }),
    ).toMatchObject([{ id: commandId, status: "failed", errorCode: "LOCAL_AI_FAILED" }]);
  });

  test("local-ai outcome kinds ride the workers category to the Local AI settings path", () => {
    expect(notificationCategory("local_ai_operation_finished")).toBe("workers");
    expect(notificationCategory("local_ai_operation_failed")).toBe("workers");
    expect(notificationTitle("local_ai_operation_finished")).toContain("finished");
    expect(notificationTitle("local_ai_operation_failed")).toContain("failed");
    expect(notificationPath({ kind: "local_ai_operation_failed" })).toBe("/chatroom/local-ai");
    expect(
      localAiOperationNotificationBody({
        operation: "Load failed",
        worker: "Build machine",
        engine: "vllm-docker",
        errorCode: "LOCAL_AI_FAILED",
      }),
    ).toBe("Load failed on Build machine · vllm-docker · LOCAL_AI_FAILED");
    const long = localAiOperationNotificationBody({
      operation: "Pull finished",
      worker: "w".repeat(200),
      engine: "e".repeat(200),
    });
    expect(long.length).toBeLessThanOrEqual(160);
  });

  /** This suite's local-AI outcome notification rows for one owner, oldest first. */
  async function outcomeRows(userId: string) {
    const rows = await services.ports.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId))
      .orderBy(notifications.createdAt);
    return rows.filter((row) => row.kind.startsWith("local_ai_operation"));
  }

  /** A fresh team with one queued-and-claimed command of `kind`, ready to receipt. */
  async function claimedCommand(kind: LocalAiCommandKind, engine?: "ollama" | "vllm-docker") {
    const team = await localTeam();
    const { id: commandId } = await team.setup.owner.caller.workers.localAi.queue({
      workspace: team.setup.workspace,
      workerId: team.worker.id,
      kind,
      ...(engine ? { engine } : {}),
      signed: await signedCommand(team.setup.owner, {
        workspaceId: team.setup.workspace,
        workerId: team.worker.id,
        kind,
      }),
    });
    await team.worker.caller.worker.localAi.claim({ commandId });
    return { team, commandId };
  }

  test("a finished pull notifies the owner exactly once, however often receipted", async () => {
    const { team, commandId } = await claimedCommand("pull", "ollama");
    await team.worker.caller.worker.localAi.finish({ commandId, status: "done" });
    await team.worker.caller.worker.localAi.finish({ commandId, status: "done" });
    await expect(
      team.worker.caller.worker.localAi.finish({
        commandId,
        status: "failed",
        error: "LOCAL_AI_FAILED",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const rows = await outcomeRows(team.setup.owner.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "local_ai_operation_finished",
      userId: team.setup.owner.id,
      workspaceId: team.setup.workspace,
    });
  });

  test("a failed load notifies the owner once with the failed kind", async () => {
    const { team, commandId } = await claimedCommand("load");
    await team.worker.caller.worker.localAi.finish({
      commandId,
      status: "failed",
      error: "LOCAL_AI_FAILED",
    });
    await team.worker.caller.worker.localAi.finish({
      commandId,
      status: "failed",
      error: "LOCAL_AI_FAILED",
    });

    const rows = await outcomeRows(team.setup.owner.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "local_ai_operation_failed",
      userId: team.setup.owner.id,
      workspaceId: team.setup.workspace,
    });
  });

  test("a quiet retune finish creates no outcome notification", async () => {
    const { team, commandId } = await claimedCommand("retune");
    await team.worker.caller.worker.localAi.finish({ commandId, status: "done" });
    expect(await outcomeRows(team.setup.owner.id)).toEqual([]);
  });

  test("restart recovery notifies the failed outcome once", async () => {
    const { team } = await claimedCommand("load");
    expect(await team.worker.caller.worker.localAi.recover()).toEqual({ failed: 1 });
    expect(await team.worker.caller.worker.localAi.recover()).toEqual({ failed: 0 });

    const rows = await outcomeRows(team.setup.owner.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("local_ai_operation_failed");
  });
});

describe("local-ai reports", () => {
  test("report upserts state, drives loaded markers, and revocation refuses further calls", async () => {
    const { setup, worker } = await localTeam();
    await services.ports.db.insert(workspaceProviders).values({
      id: crypto.randomUUID(),
      workspaceId: setup.workspace,
      slug: "local-worker",
      enabled: true,
      snapshot: {
        slug: "local-worker",
        name: "Local Worker",
        npm: "@ai-sdk/openai-compatible",
        env: ["LOCAL_KEY"],
        api: "http://127.0.0.1:11434/v1",
        models: [
          {
            model: "llama-catalogue",
            upstream_model_id: "llama-upstream",
            context: 8192,
            max_output: 1024,
            pricing: { input: "0", output: "0" },
            supported_parameters: [],
            moderated: false,
          },
        ],
      },
    });

    const reportFor = (state: "loaded" | "unloaded") => ({
      workerId: worker.id,
      observedAt: Date.now(),
      engines: [{ engine: "ollama" as const, available: true }],
      models: [
        {
          engine: "ollama" as const,
          modelId: "llama-engine",
          capabilities: ["chat" as const],
          capabilitiesKnown: true,
          state,
          endpoint: {
            url: "http://127.0.0.1:11434",
            kind: "openai-compatible" as const,
            upstreamModelId: "llama-upstream",
          },
        },
      ],
      operations: [],
      actions: [],
      resolutions: [],
      preflights: [],
    });

    // A report naming another Worker is refused (and stores nothing).
    await expect(
      worker.caller.worker.localAi.report({
        ...reportFor("loaded"),
        workerId: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await worker.caller.worker.localAi.report(reportFor("loaded"));
    const [state] = await setup.owner.caller.workers.localAi.state({ workspace: setup.workspace });
    expect(state).toMatchObject({ workerId: worker.id, stale: false });
    if (typeof state?.observedAt !== "number") throw new Error("Expected an observedAt");
    expect(Date.now() - state.observedAt).toBeLessThan(10_000);
    expect(state?.report).toMatchObject({
      workerId: worker.id,
      models: [{ modelId: "llama-engine", state: "loaded" }],
    });

    const markerKey = localAiLoadedKey(setup.workspace, "local-worker", "llama-catalogue");
    const marker = await services.ports.kv.get(markerKey);
    if (!marker) throw new Error("Expected a loaded marker");
    expect(JSON.parse(marker)).toMatchObject({ loadedAt: expect.any(Number) });

    // Reporting the model unloaded deletes its marker.
    await worker.caller.worker.localAi.report(reportFor("unloaded"));
    expect(await services.ports.kv.get(markerKey)).toBeNull();

    // Revocation applies on the next call, for claims and reports alike.
    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id });
    await expect(worker.caller.worker.localAi.report(reportFor("loaded"))).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      worker.caller.worker.localAi.claim({ commandId: "missing" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await setup.owner.caller.workers.localAi.state({ workspace: setup.workspace })).toEqual(
      [],
    );
  });
});

describe("local-ai tuning profiles", () => {
  test("saveProfile validates the engine and bind host by field name, then upserts", async () => {
    const { setup, worker } = await localTeam();

    await expect(
      setup.owner.caller.workers.localAi.saveProfile({
        workspace: setup.workspace,
        workerId: worker.id,
        engine: "vllm-docker",
        profile: { engine: "ollama", contextLength: 8192 },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("engine") });

    await expect(
      setup.owner.caller.workers.localAi.saveProfile({
        workspace: setup.workspace,
        workerId: worker.id,
        engine: "ollama",
        profile: { engine: "ollama", bindHost: "0.0.0.0" },
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("bindHost"),
    });

    const saved = await setup.owner.caller.workers.localAi.saveProfile({
      workspace: setup.workspace,
      workerId: worker.id,
      engine: "ollama",
      profile: { engine: "ollama", bindHost: "127.0.0.1", contextLength: 8192 },
    });
    const resaved = await setup.owner.caller.workers.localAi.saveProfile({
      workspace: setup.workspace,
      workerId: worker.id,
      engine: "ollama",
      profile: { engine: "ollama", bindHost: "127.0.0.1", contextLength: 16384 },
    });
    expect(resaved).toEqual(saved);
    await setup.owner.caller.workers.localAi.saveProfile({
      workspace: setup.workspace,
      workerId: worker.id,
      engine: "ollama",
      modelId: "llama-engine",
      profile: { engine: "ollama", contextLength: 4096 },
    });

    expect(
      await setup.owner.caller.workers.localAi.profiles({ workspace: setup.workspace }),
    ).toMatchObject([
      {
        workerId: worker.id,
        engine: "ollama",
        modelId: null,
        profile: { engine: "ollama", contextLength: 16384 },
      },
      {
        workerId: worker.id,
        engine: "ollama",
        modelId: "llama-engine",
        profile: { engine: "ollama", contextLength: 4096 },
      },
    ]);
  });
});
