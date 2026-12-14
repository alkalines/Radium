import { beforeAll, describe, expect, test } from "bun:test";
import type { AcpAgentDefinition, AcpAgentReport, AcpCommandKind } from "contracts/acp/contract";
import { eq } from "drizzle-orm";
import {
  acpAgentDefinitionStatement,
  acpAnswerStatement,
  acpBindingStatement,
  acpCommandStatement,
  CAPSULE_BYTES,
  randomBytes,
  sign,
  toBase64Url,
} from "radium-crypto";

import { CHAT_DELETED_JOB, chatDeletedPayloadSchema } from "chatroom/chats/deletion";
import { acpAgentSessions, acpCommands, acpSessions } from "agent-runtime/db/schema/acp";
import { drainJobs } from "platform/jobs/drain";
import { defineJob } from "platform/jobs/registry";
import type { Services } from "../http/services";
import { getTestServices } from "../test/auth";
import {
  type ChatTestUser,
  createKeyedChat,
  keyedTeam,
  type KeyedTeam,
  TestChatKeys,
} from "../test/chats";
import { certifiedWorker, type TestWorker } from "../test/workers";
import { createChatDeletedHandler } from "agent-runtime/acp/chat-deleted";
import { pruneAcp } from "agent-runtime/acp/retention";
import type { AcpStreamEvent } from "agent-runtime/acp/stream";

let services: Services;

beforeAll(async () => {
  services = await getTestServices();
  // The `chat.deleted` handler over the test ports (production wires the same factory over the
  // process ports in `jobs/handlers.ts`); deletion enqueues it in the chat's transaction now.
  defineJob(
    CHAT_DELETED_JOB,
    chatDeletedPayloadSchema,
    createChatDeletedHandler(
      async () => services.ports.db,
      async () => services.ports.kv,
    ),
  );
});

const capabilities = {
  loadSession: true,
  list: true,
  resume: false,
  close: true,
  delete: true,
  fork: false,
  logout: false,
  image: false,
  audio: false,
  embeddedContext: false,
  mcpHttp: false,
  mcpSse: false,
};

function report(agentId = "test-agent"): AcpAgentReport {
  return {
    agentId,
    name: "Test Agent",
    version: "1.0.0",
    source: "custom",
    status: "ready",
    capabilities,
    authMethods: [],
  };
}

type Worker = TestWorker & { keys: Awaited<ReturnType<typeof certifiedWorker>>["keys"] };

/** A keyed team with a certified Worker reporting one agent, and a temp directory for Sessions. */
async function acpTeam(): Promise<{ setup: KeyedTeam; worker: Worker }> {
  const setup = await keyedTeam();
  const worker = await certifiedWorker(setup);
  await worker.caller.worker.reportPresence({ tempDirectory: "/tmp/radium-acp" });
  await worker.caller.worker.acp.reportAgents({ agents: [report()] });
  return { setup, worker };
}

/** A command sealed (random bytes: the server never opens it) and signed by `user`. */
async function signedCommand(
  user: ChatTestUser,
  input: { workspaceId: string; workerId: string; chatId: string; kind: AcpCommandKind | "import" },
  clientId: string = crypto.randomUUID(),
) {
  const payload = randomBytes(CAPSULE_BYTES + 64);
  const signature = await sign(
    user.identity.signingSeed,
    acpCommandStatement({ ...input, clientId, payload }),
  );
  return {
    clientId,
    payload: toBase64Url(payload),
    signature: toBase64Url(signature),
    signerKeyId: user.identity.keyId,
  };
}

/** Creates a Session as the owner and publishes its binding version 1, as the web client does. */
async function createSession(
  setup: KeyedTeam,
  worker: Worker,
  scope: "personal" | "workspace" = "workspace",
) {
  const keys = new TestChatKeys(setup.workspace, setup.owner.identity);
  const targets =
    scope === "workspace"
      ? { identities: [], workspace: setup.workspaceWrap }
      : { identities: [setup.owner.identity] };
  const { chatId } = await setup.owner.caller.acp.createSession({
    workspace: setup.workspace,
    scope,
    keys: await keys.setup(targets),
    worker: worker.id,
    agentId: "test-agent",
  });
  await setup.owner.caller.acp.publishBinding({
    chatId,
    binding: await bindingFor(setup, worker, chatId, keys.e2eeId, scope, 1),
  });
  return { chatId, keys };
}

async function bindingFor(
  setup: KeyedTeam,
  worker: Worker,
  chatId: string,
  e2eeId: string,
  scope: "personal" | "shared" | "workspace",
  version: number,
  members: string[] = [],
) {
  const signature = await sign(
    setup.owner.identity.signingSeed,
    acpBindingStatement({
      workspaceId: setup.workspace,
      chatId,
      chatE2eeId: e2eeId,
      creatorUserId: setup.owner.id,
      workerId: worker.id,
      agentId: "test-agent",
      profile: "native",
      cwd: "/tmp/radium-acp",
      scope,
      members,
      version,
    }),
  );
  return {
    version,
    scope,
    members,
    signerKeyId: setup.owner.identity.keyId,
    signature: toBase64Url(signature),
  };
}

function frame(seqFrom: number, seqTo = seqFrom, kind: "snapshot" | "live" = "live") {
  return { seqFrom, seqTo, kind, payload: toBase64Url(randomBytes(CAPSULE_BYTES + 32)) };
}

function capsule(chatEpoch: number) {
  return {
    chatEpoch,
    capsule: toBase64Url(randomBytes(CAPSULE_BYTES)),
    signature: toBase64Url(randomBytes(64)),
  };
}

/** Reads `acp.stream` events of `user` until `done` holds or two seconds pass. */
async function readStream(
  user: ChatTestUser,
  chatId: string,
  done: (events: AcpStreamEvent[]) => boolean,
  lastEventId?: string,
) {
  const iterable = (await user.caller.acp.stream({ chatId, lastEventId })) as AsyncIterable<
    [string, AcpStreamEvent]
  >;
  const iterator = iterable[Symbol.asyncIterator]();
  const events: AcpStreamEvent[] = [];
  let lastId: string | undefined;
  // A deadline only bounds a failing read; reads end as soon as `done` holds.
  const deadline = Date.now() + 2_000;
  try {
    while (!done(events)) {
      const next = await Promise.race([
        iterator.next(),
        Bun.sleep(Math.max(0, deadline - Date.now())).then(() => null),
      ]);
      if (!next || next.done) break;
      const [id, event] = next.value;
      lastId = id;
      events.push(event);
    }
  } finally {
    void iterator.return?.();
  }
  return { events, lastId };
}

describe("agent definitions", () => {
  test("only the owner saves signed definitions; Workers read them with the authorization", async () => {
    const { setup, worker } = await acpTeam();
    const definition: AcpAgentDefinition = {
      agentId: "test-agent",
      name: "Test Agent",
      command: "test-agent",
      args: ["--acp"],
      env: [],
      enabled: true,
      source: "custom",
    };
    const authorize = async (issuedAt: number, signer = setup.owner) => ({
      issuedAt,
      signerKeyId: signer.identity.keyId,
      signature: toBase64Url(
        await sign(
          signer.identity.signingSeed,
          acpAgentDefinitionStatement({ workspaceId: setup.workspace, issuedAt, definition }),
        ),
      ),
    });

    await expect(
      setup.member.caller.acp.saveDefinition({
        workspace: setup.workspace,
        definition,
        authorization: await authorize(1, setup.member),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      setup.stranger.caller.acp.definitions({ workspace: setup.workspace }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Signed by someone other than the owner, or over other content.
    await expect(
      setup.owner.caller.acp.saveDefinition({
        workspace: setup.workspace,
        definition: { ...definition, command: "other" },
        authorization: await authorize(1),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const { id } = await setup.owner.caller.acp.saveDefinition({
      workspace: setup.workspace,
      definition,
      authorization: await authorize(1),
    });
    // A replay of the same authorization cannot roll an edit back.
    await expect(
      setup.owner.caller.acp.saveDefinition({
        workspace: setup.workspace,
        id,
        definition,
        authorization: await authorize(1),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      setup.owner.caller.acp.saveDefinition({
        workspace: setup.workspace,
        definition,
        authorization: await authorize(2),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const [stored] = await worker.caller.worker.acp.definitions();
    expect(stored).toMatchObject({ agentId: "test-agent", authorization: { issuedAt: 1 } });
  });

  test("Worker reports replace the catalog and keep defaults across probe-only reports", async () => {
    const { setup, worker } = await acpTeam();
    const defaults = { commands: [{ name: "plan", description: "Plan" }] };
    await worker.caller.worker.acp.reportAgents({
      agents: [{ ...report(), defaults }, report("second")],
    });
    const kept = await worker.caller.worker.acp.reportAgents({ agents: [report()] });
    expect(kept["test-agent"]).toEqual(defaults);
    const listed = await setup.owner.caller.acp.agents({ workspace: setup.workspace });
    expect(listed.map((row) => row.agentId)).toEqual(["test-agent"]);
    await expect(
      setup.member.caller.acp.agents({ workspace: setup.workspace }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("a redirect Gateway profile needs the Worker's reported providers", async () => {
    const { setup, worker } = await acpTeam();
    const definition: AcpAgentDefinition = {
      agentId: "test-agent",
      name: "Test Agent",
      command: "test-agent",
      args: ["--acp"],
      env: [],
      gateway: { enabled: true, env: [] },
      enabled: true,
      source: "custom",
    };
    await setup.owner.caller.acp.saveDefinition({
      workspace: setup.workspace,
      definition,
      authorization: {
        issuedAt: 1,
        signerKeyId: setup.owner.identity.keyId,
        signature: toBase64Url(
          await sign(
            setup.owner.identity.signingSeed,
            acpAgentDefinitionStatement({ workspaceId: setup.workspace, issuedAt: 1, definition }),
          ),
        ),
      },
    });
    await setup.owner.caller.workers.setGatewayAccess({
      workspace: setup.workspace,
      workerId: worker.id,
      enabled: true,
    });
    await worker.caller.worker.mintGatewayKey();

    const createGateway = async () => {
      const keys = new TestChatKeys(setup.workspace, setup.owner.identity);
      return setup.owner.caller.acp.createSession({
        workspace: setup.workspace,
        scope: "workspace",
        keys: await keys.setup({ identities: [], workspace: setup.workspaceWrap }),
        worker: worker.id,
        agentId: "test-agent",
        profile: "gateway",
      });
    };
    // The catalog report carries no providers yet, so no redirect profile is offered.
    await expect(createGateway()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await worker.caller.worker.acp.reportAgents({
      agents: [
        {
          ...report(),
          providers: [{ providerId: "openai", supported: ["openai"], required: false }],
        },
      ],
    });
    const listed = await setup.owner.caller.acp.agents({ workspace: setup.workspace });
    expect(listed[0]?.providers).toEqual([
      { providerId: "openai", supported: ["openai"], required: false },
    ]);
    const { chatId } = await createGateway();
    expect(chatId).toBeTruthy();
  });
});

describe("sessions and commands", () => {
  test("owner-only creation; the creator's binding gates commands; readers act, others cannot see", async () => {
    const { setup, worker } = await acpTeam();
    await expect(
      setup.member.caller.acp.createSession({
        workspace: setup.workspace,
        scope: "workspace",
        keys: await new TestChatKeys(setup.workspace, setup.member.identity).setup({
          identities: [],
          workspace: setup.workspaceWrap,
        }),
        worker: worker.id,
        agentId: "test-agent",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const keys = new TestChatKeys(setup.workspace, setup.owner.identity);
    const { chatId } = await setup.owner.caller.acp.createSession({
      workspace: setup.workspace,
      scope: "workspace",
      keys: await keys.setup({ identities: [], workspace: setup.workspaceWrap }),
      worker: worker.id,
      agentId: "test-agent",
    });
    const command = (user: ChatTestUser) =>
      signedCommand(user, {
        workspaceId: setup.workspace,
        workerId: worker.id,
        chatId,
        kind: "prompt",
      });

    // No binding yet: nothing is dispatched.
    await expect(
      setup.member.caller.acp.prompt({ chatId, signed: await command(setup.member) }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      setup.member.caller.acp.publishBinding({
        chatId,
        binding: await bindingFor(setup, worker, chatId, keys.e2eeId, "workspace", 1),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // A binding for another audience does not verify.
    await expect(
      setup.owner.caller.acp.publishBinding({
        chatId,
        binding: await bindingFor(setup, worker, chatId, keys.e2eeId, "personal", 1),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await setup.owner.caller.acp.publishBinding({
      chatId,
      binding: await bindingFor(setup, worker, chatId, keys.e2eeId, "workspace", 1),
    });

    await expect(setup.stranger.caller.acp.session({ chatId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // A command signed by someone else than the caller is refused.
    await expect(
      setup.member.caller.acp.prompt({ chatId, signed: await command(setup.other) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const signed = await command(setup.member);
    const { commandId } = await setup.member.caller.acp.prompt({ chatId, signed });
    expect((await setup.member.caller.acp.prompt({ chatId, signed })).commandId).toBe(commandId);
    await expect(
      setup.owner.caller.acp.prompt({ chatId, signed: await command(setup.owner) }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await setup.owner.caller.acp.session({ chatId })).status).toBe("starting");
    expect((await setup.member.caller.chats.get({ chatId })).agent).toMatchObject({
      workerId: worker.id,
      agentId: "test-agent",
    });

    // The Worker claims once; the sealed payload is erased by the claim.
    const [assigned] = await worker.caller.worker.acp.commands();
    expect(assigned).toMatchObject({ id: commandId, kind: "prompt", chatId });
    const claim = await worker.caller.worker.acp.claim({ commandId });
    expect(claim).toMatchObject({
      kind: "prompt",
      clientId: signed.clientId,
      signed: { payload: signed.payload, signature: signed.signature },
      by: setup.member.id,
      session: {
        agentId: "test-agent",
        cwd: "/tmp/radium-acp",
        e2ee: { e2eeId: keys.e2eeId, binding: { version: 1, scope: "workspace" } },
      },
    });
    expect(await worker.caller.worker.acp.claim({ commandId })).toBeNull();
    const [row] = await services.ports.db
      .select()
      .from(acpCommands)
      .where(eq(acpCommands.id, commandId));
    expect(row).toMatchObject({ status: "claimed", payload: null, signature: null });

    await worker.caller.worker.acp.finish({ commandId, status: "done" });
    await worker.caller.worker.acp.finish({ commandId, status: "done" });
    await expect(
      worker.caller.worker.acp.finish({ commandId, status: "failed", error: "ACP_FAILED" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("a personal Session stays invisible to everyone but its creator", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId } = await createSession(setup, worker, "personal");
    await expect(setup.member.caller.acp.session({ chatId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(setup.member.caller.acp.stream({ chatId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("cancelling an unclaimed prompt needs no Worker; recovery fails claimed work", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId } = await createSession(setup, worker);
    const base = { workspaceId: setup.workspace, workerId: worker.id, chatId };
    await setup.owner.caller.acp.prompt({
      chatId,
      signed: await signedCommand(setup.owner, { ...base, kind: "prompt" }),
    });
    await setup.owner.caller.acp.cancel({
      chatId,
      signed: await signedCommand(setup.owner, { ...base, kind: "cancel" }),
    });
    expect(await setup.owner.caller.acp.session({ chatId })).toMatchObject({
      status: "idle",
      stopReason: "cancelled",
    });
    expect(await worker.caller.worker.acp.commands()).toEqual([]);

    const { commandId } = await setup.owner.caller.acp.prompt({
      chatId,
      signed: await signedCommand(setup.owner, { ...base, kind: "prompt" }),
    });
    await worker.caller.worker.acp.claim({ commandId });
    await worker.caller.worker.acp.updateSession({ chatId, patch: { status: "running" } });
    await worker.caller.worker.acp.recover();
    expect((await setup.owner.caller.acp.session({ chatId })).status).toBe("failed");
    expect((await setup.owner.caller.chats.get({ chatId })).interruption).toBe("failed");
  });

  test("a session id binds once with the Worker's proof; other Workers cannot touch the Session", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId } = await createSession(setup, worker);
    const proof = toBase64Url(randomBytes(64));
    await expect(
      worker.caller.worker.acp.updateSession({ chatId, patch: { sessionId: "agent-1" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await worker.caller.worker.acp.updateSession({
      chatId,
      patch: { sessionId: "agent-1", sessionProof: proof, status: "idle" },
    });
    await expect(
      worker.caller.worker.acp.updateSession({
        chatId,
        patch: { sessionId: "agent-2", sessionProof: proof },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const index = await setup.owner.caller.acp.sessionIndex({
      workspace: setup.workspace,
      agentId: "test-agent",
    });
    expect(index.page).toMatchObject([{ sessionId: "agent-1", chatId }]);

    const other = await certifiedWorker(setup);
    await expect(
      other.caller.worker.acp.updateSession({ chatId, patch: { status: "failed" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("openSession hides a session linked to a chat the owner cannot see", async () => {
    const { setup, worker } = await acpTeam();
    const keys = async () =>
      new TestChatKeys(setup.workspace, setup.owner.identity).setup({
        identities: [setup.owner.identity],
      });
    const link = async (sessionId: string, chatId: string) => {
      await services.ports.db.insert(acpAgentSessions).values({
        workerId: worker.id,
        agentId: "test-agent",
        sessionId,
        workspaceId: setup.workspace,
        cwd: "/tmp/radium-acp",
        updatedAt: new Date(),
        chatId,
      });
    };
    const open = async (sessionId: string) =>
      setup.owner.caller.acp.openSession({
        workspace: setup.workspace,
        worker: worker.id,
        agentId: "test-agent",
        sessionId,
        keys: await keys(),
      });

    // A shared chat between the two members: the workspace owner is not a member.
    const hidden = await createKeyedChat(setup, setup.member, "shared", [setup.other]);
    await link("hidden-1", hidden.id);
    await expect(open("hidden-1")).rejects.toMatchObject({ code: "NOT_FOUND" });

    // The index leaves the hidden row out, and the owner is not a member of its chat.
    const index = await setup.owner.caller.acp.sessionIndex({
      workspace: setup.workspace,
      agentId: "test-agent",
    });
    expect(index.page.map((row) => row.sessionId)).not.toContain("hidden-1");

    // Visible linked chats still open to their existing chat: workspace scope, and a shared
    // chat the owner belongs to.
    const workspaceChat = await createKeyedChat(setup, setup.owner, "workspace");
    await link("visible-1", workspaceChat.id);
    const shared = await createKeyedChat(setup, setup.member, "shared", [setup.other, setup.owner]);
    await link("visible-2", shared.id);
    await expect(open("visible-1")).resolves.toEqual({ chatId: workspaceChat.id });
    await expect(open("visible-2")).resolves.toEqual({ chatId: shared.id });
  });
});

describe("frames", () => {
  test("two viewers read one warm epoch from its start; retries are skipped, gaps restart", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId, keys } = await createSession(setup, worker);

    // Nobody watches: the Worker's frames are refused as cold.
    expect(
      (
        await worker.caller.worker.acp.startEpoch({
          chatId,
          epoch: 1,
          capsule: capsule(keys.epoch),
        })
      ).accepted,
    ).toBe(false);

    const opened = await readStream(setup.owner, chatId, (events) => events.length >= 1);
    expect(opened.events).toEqual([{ type: "epoch", epoch: 0 }]);
    expect((await worker.caller.worker.acp.warmSessions()).map((row) => row.chatId)).toEqual([
      chatId,
    ]);

    const opening = capsule(keys.epoch);
    expect(
      (await worker.caller.worker.acp.startEpoch({ chatId, epoch: 1, capsule: opening })).accepted,
    ).toBe(true);
    // An exact retry is accepted; other capsule bytes for the same epoch are not.
    expect(
      (await worker.caller.worker.acp.startEpoch({ chatId, epoch: 1, capsule: opening })).accepted,
    ).toBe(true);
    await expect(
      worker.caller.worker.acp.startEpoch({ chatId, epoch: 1, capsule: capsule(keys.epoch) }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const frames = [frame(0, 2, "snapshot"), frame(3), frame(4, 5)];
    const before = (
      await services.ports.db.select().from(acpSessions).where(eq(acpSessions.chatId, chatId))
    )[0];
    expect(
      await worker.caller.worker.acp.appendFrames({ chatId, epoch: 1, frames: frames.slice(0, 2) }),
    ).toEqual({ status: "ok" });
    expect(await worker.caller.worker.acp.appendFrames({ chatId, epoch: 1, frames })).toEqual({
      status: "ok",
    });
    const after = (
      await services.ports.db.select().from(acpSessions).where(eq(acpSessions.chatId, chatId))
    )[0];
    // Frames never touch Postgres.
    expect(after?.updatedAt).toEqual(before?.updatedAt);

    for (const viewer of [setup.owner, setup.member]) {
      const read = await readStream(viewer, chatId, (events) => events.length >= 4);
      expect(read.events).toEqual([
        { type: "epoch", epoch: 1 },
        ...frames.map((sent) => ({ type: "frame" as const, frame: sent })),
      ]);
    }
    expect((await setup.member.caller.acp.streamCapsule({ chatId, epoch: 1 }))?.capsule).toBe(
      opening.capsule,
    );

    // A conflicting retry and a gap both make the Worker open a new epoch.
    expect(
      await worker.caller.worker.acp.appendFrames({ chatId, epoch: 1, frames: [frame(3)] }),
    ).toEqual({ status: "restart" });
    expect(
      await worker.caller.worker.acp.appendFrames({ chatId, epoch: 1, frames: [frame(9)] }),
    ).toEqual({ status: "restart" });
  });

  test("a restarted Worker opens the next epoch and viewers follow it after resuming", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId, keys } = await createSession(setup, worker);
    await readStream(setup.owner, chatId, (events) => events.length >= 1);
    await worker.caller.worker.acp.startEpoch({ chatId, epoch: 1, capsule: capsule(keys.epoch) });
    await worker.caller.worker.acp.appendFrames({
      chatId,
      epoch: 1,
      frames: [frame(0, 0, "snapshot")],
    });
    const first = await readStream(setup.owner, chatId, (events) => events.length >= 2);

    // After a restart the Worker reads the stored epoch and opens the next one.
    const [warm] = await worker.caller.worker.acp.warmSessions();
    expect(warm?.epoch).toBe(1);
    await expect(
      worker.caller.worker.acp.startEpoch({ chatId, epoch: 1, capsule: capsule(keys.epoch) }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await worker.caller.worker.acp.startEpoch({ chatId, epoch: 2, capsule: capsule(keys.epoch) });
    const snapshot = frame(0, 1, "snapshot");
    await worker.caller.worker.acp.appendFrames({ chatId, epoch: 2, frames: [snapshot] });
    expect(
      await worker.caller.worker.acp.appendFrames({ chatId, epoch: 1, frames: [frame(1)] }),
    ).toEqual({ status: "restart" });

    const resumed = await readStream(
      setup.owner,
      chatId,
      (events) => events.length >= 2,
      first.lastId,
    );
    expect(resumed.events).toEqual([
      { type: "epoch", epoch: 2 },
      { type: "frame", frame: snapshot },
    ]);
  });
});

describe("interactions", () => {
  test("a reader answers once with a signed answer; the Worker resolves it", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId, keys } = await createSession(setup, worker);
    const sealed = {
      kind: "permission" as const,
      epoch: keys.epoch,
      box: toBase64Url(randomBytes(CAPSULE_BYTES + 100)),
      signature: toBase64Url(randomBytes(64)),
    };
    await expect(
      worker.caller.worker.acp.openInteraction({ chatId, requestKey: "r1", sealed }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await worker.caller.worker.acp.updateSession({ chatId, patch: { status: "running" } });
    const { interactionId } = await worker.caller.worker.acp.openInteraction({
      chatId,
      requestKey: "r1",
      sealed,
    });
    expect(
      (await worker.caller.worker.acp.openInteraction({ chatId, requestKey: "r1", sealed }))
        .interactionId,
    ).toBe(interactionId);
    expect((await setup.member.caller.acp.session({ chatId })).status).toBe("awaiting");
    expect(await setup.member.caller.acp.interactions({ chatId })).toMatchObject([
      { id: interactionId, kind: "permission", status: "pending" },
    ]);

    const answer = async (user: ChatTestUser) => {
      const box = randomBytes(CAPSULE_BYTES + 40);
      const signature = await sign(
        user.identity.signingSeed,
        acpAnswerStatement({
          workspaceId: setup.workspace,
          workerId: worker.id,
          chatId,
          requestKey: "r1",
          answer: box,
        }),
      );
      return {
        answer: toBase64Url(box),
        signature: toBase64Url(signature),
        signerKeyId: user.identity.keyId,
      };
    };
    await expect(
      setup.stranger.caller.acp.answer({ interactionId, sealed: await answer(setup.stranger) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const sent = await answer(setup.member);
    await setup.member.caller.acp.answer({ interactionId, sealed: sent });
    await expect(
      setup.owner.caller.acp.answer({ interactionId, sealed: await answer(setup.owner) }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await worker.caller.worker.acp.answered()).toEqual([
      { id: interactionId, chatId, requestKey: "r1", sealed: sent },
    ]);
    await worker.caller.worker.acp.resolveInteraction({ interactionId, status: "resolved" });
    expect((await setup.member.caller.acp.session({ chatId })).status).toBe("running");
    expect(await setup.member.caller.acp.interactions({ chatId })).toEqual([]);
  });
});

describe("notifications", () => {
  test("turn ends and open requests notify the user who sent the prompt, once each", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId, keys } = await createSession(setup, worker);
    const base = { workspaceId: setup.workspace, workerId: worker.id, chatId };
    const prompt = async () =>
      setup.member.caller.acp.prompt({
        chatId,
        signed: await signedCommand(setup.member, { ...base, kind: "prompt" }),
      });
    const request = (kind: "permission" | "elicitation") => ({
      kind,
      epoch: keys.epoch,
      box: toBase64Url(randomBytes(CAPSULE_BYTES + 100)),
      signature: toBase64Url(randomBytes(64)),
    });
    const update = (
      patch: Parameters<Worker["caller"]["worker"]["acp"]["updateSession"]>[0]["patch"],
    ) => worker.caller.worker.acp.updateSession({ chatId, patch });
    const told = async (user: ChatTestUser) =>
      (await user.caller.notifications.recent()).map((item) => item.kind).reverse();

    // A turn the member started waits for an approval, then a question, then finishes.
    await prompt();
    await update({ status: "running" });
    await worker.caller.worker.acp.openInteraction({
      chatId,
      requestKey: "r1",
      sealed: request("permission"),
    });
    await worker.caller.worker.acp.openInteraction({
      chatId,
      requestKey: "r1",
      sealed: request("permission"),
    });
    await worker.caller.worker.acp.openInteraction({
      chatId,
      requestKey: "r2",
      sealed: request("elicitation"),
    });
    expect(await told(setup.member)).toEqual(["session_approval", "session_question"]);

    await update({ status: "idle", stopReason: "end_turn" });
    await update({ status: "idle", stopReason: "end_turn" });
    expect(await told(setup.member)).toEqual([
      "session_approval",
      "session_question",
      "session_finished",
    ]);

    // A cancelled turn is the user's own doing.
    await prompt();
    await update({ status: "running" });
    await update({ status: "idle", stopReason: "cancelled" });
    expect(await told(setup.member)).toHaveLength(3);

    // A failure notifies once, however often it is reported.
    await prompt();
    await update({ status: "running" });
    await update({ status: "failed" });
    await update({ status: "failed" });
    expect(await told(setup.member)).toEqual([
      "session_approval",
      "session_question",
      "session_finished",
      "session_failed",
    ]);

    // Other readers and the owner are not told about the member's turn.
    expect(await told(setup.owner)).toEqual([]);
    expect(await told(setup.other)).toEqual([]);
    expect((await setup.member.caller.notifications.recent())[0]).toMatchObject({
      chat: chatId,
      workspace: setup.workspace,
    });
  });

  test("a turn that was never prompted notifies nobody", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId } = await createSession(setup, worker);
    await worker.caller.worker.acp.updateSession({ chatId, patch: { status: "running" } });
    await worker.caller.worker.acp.updateSession({
      chatId,
      patch: { status: "idle", stopReason: "end_turn" },
    });
    for (const user of [setup.owner, setup.member]) {
      expect(await user.caller.notifications.recent()).toEqual([]);
    }
  });
});

describe("deletion and retention", () => {
  test("deleting a Session queues its signed close with the binding snapshot", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId, keys } = await createSession(setup, worker);
    await worker.caller.worker.acp.updateSession({
      chatId,
      patch: { sessionId: "agent-9", sessionProof: toBase64Url(randomBytes(64)) },
    });
    const signed = await signedCommand(setup.member, {
      workspaceId: setup.workspace,
      workerId: worker.id,
      chatId,
      kind: "delete",
    });
    await setup.member.caller.chats.delete({ chatId, acp: { deleteInAgent: true, signed } });
    // The signed close/delete is queued by the `chat.deleted` job handler after the deletion
    // commits; drain it (production's job worker picks it up on the wake signal).
    while (await drainJobs(services.ports.db)) {}

    const [assigned] = await worker.caller.worker.acp.commands();
    expect(assigned).toMatchObject({ kind: "delete", chatId: null });
    const claim = await worker.caller.worker.acp.claim({ commandId: assigned!.id });
    expect(claim?.target).toMatchObject({
      chat: chatId,
      e2eeId: keys.e2eeId,
      sessionId: "agent-9",
      binding: { version: 1 },
      sessionProof: { kind: "worker" },
    });
    // `delete` also drops the session from the owner's index.
    const index = await setup.owner.caller.acp.sessionIndex({
      workspace: setup.workspace,
      agentId: "test-agent",
    });
    expect(index.page).toEqual([]);
  });

  test("finished commands are pruned; a revoked Worker's calls are refused", async () => {
    const { setup, worker } = await acpTeam();
    const { chatId } = await createSession(setup, worker);
    const { commandId } = await setup.owner.caller.acp.prompt({
      chatId,
      signed: await signedCommand(setup.owner, {
        workspaceId: setup.workspace,
        workerId: worker.id,
        chatId,
        kind: "prompt",
      }),
    });
    await worker.caller.worker.acp.claim({ commandId });
    await worker.caller.worker.acp.finish({ commandId, status: "done" });
    await services.ports.db
      .update(acpCommands)
      .set({ finishedAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(acpCommands.id, commandId));
    await pruneAcp(services.ports.db);
    expect(
      await services.ports.db.select().from(acpCommands).where(eq(acpCommands.id, commandId)),
    ).toEqual([]);

    await setup.owner.caller.workers.revoke({ workspace: setup.workspace, workerId: worker.id });
    await expect(worker.caller.worker.acp.commands()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});
