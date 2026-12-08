import { afterEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  acpCommandStatement,
  decodeCapsule,
  fromBase64Url,
  openBox,
  openCapsule,
  openWithCapsule,
  sign,
  toBase64Url,
  utf8,
  verify,
  workerObjectStatement,
} from "radium-crypto";
import type {
  AcpAgentDefinition,
  AcpCommandPayload,
  AcpInteractionRequest,
  AcpOp,
  AcpSignedBinding,
} from "contracts/acp/contract";
import { WorkerTrustError } from "../e2ee/trust.js";
import { AcpHost } from "./host.js";
import { AcpSigned } from "./signed.js";
import type { AcpClaim } from "./transport.js";
import {
  authorized,
  CHAT,
  definition,
  E2EE_ID,
  environment,
  fakeTrust,
  sealedAnswer,
  SignedTransport,
  signedBinding,
  signedCommand,
  until,
  user,
  WORKER_ID,
  WORKSPACE,
  type Environment,
  type User,
} from "./test-pairing.js";

const hosts: AcpHost[] = [];

async function startPaired(env: Environment, transport: SignedTransport) {
  await transport.serve([definition()]);
  const host = new AcpHost(transport, {}, fakeTrust(env));
  hosts.push(host);
  host.setAvailable(true);
  await until(() => transport.reports.length > 0 && transport.syncs.some((sync) => sync.finish));
  return host;
}

async function setup(binding?: AcpSignedBinding) {
  const env = await environment();
  return { env, transport: new SignedTransport(env, binding ?? (await signedBinding(env))) };
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
});

describe("paired ACP host refuses what the backend could have authored", () => {
  it("does not probe a server-provided executable the owner did not authorize", async () => {
    const { env, transport } = await setup();
    transport.catalog = [await authorized(env, definition(), Date.now(), env.member)];
    const host = new AcpHost(transport, {}, fakeTrust(env));
    hosts.push(host);
    host.setAvailable(true);
    await until(() => transport.reportCount > 0);
    expect(transport.reports).toEqual([]);
    expect(transport.syncs).toEqual([]);
  });

  it("refuses unsigned, tampered, rolled-back and equivocated launch definitions", async () => {
    const { env, transport } = await setup();
    const verifier = new AcpSigned(fakeTrust(env), transport);
    const initial = definition();
    const unsigned = {
      ...initial,
      authorization: {
        issuedAt: Date.now(),
        signerKeyId: env.owner.keyId,
        signature: toBase64Url(new Uint8Array(64)),
      },
    };
    expect(await verifier.verifyDefinition(unsigned)).toBe(false);
    const authorize = (value: AcpAgentDefinition, issuedAt: number, signer = env.owner) =>
      authorized(env, value, issuedAt, signer);
    const approved = await authorize(initial, 100);
    expect(await verifier.verifyDefinition(approved)).toBe(true);
    expect(await verifier.verifyDefinition({ ...approved, command: "/tmp/attacker" })).toBe(false);
    expect(await verifier.verifyDefinition(await authorize(initial, 99))).toBe(false);
    expect(
      await verifier.verifyDefinition(await authorize({ ...initial, command: "/tmp/other" }, 100)),
    ).toBe(false);
    expect(await verifier.verifyDefinition(await authorize(initial, 101, env.member))).toBe(false);
    expect(
      await verifier.verifyDefinition(await authorize({ ...initial, enabled: false }, 101)),
    ).toBe(true);
    expect(await verifier.verifyDefinition(approved)).toBe(false);
  });

  it("refuses a far-future launch definition without poisoning the high-water", async () => {
    const { env, transport } = await setup();
    const verifier = new AcpSigned(fakeTrust(env), transport);
    expect(
      await verifier.verifyDefinition(
        await authorized(env, definition(), Date.now() + 60 * 60_000),
      ),
    ).toBe(false);
    expect(await verifier.verifyDefinition(await authorized(env, definition()))).toBe(true);
  });

  it("retries a launch definition after a trust failure instead of disabling the agent", async () => {
    const { env, transport } = await setup();
    const trust = fakeTrust(env);
    const verifyUser = trust.verifyUser.bind(trust);
    let rosterAvailable = false;
    trust.verifyUser = async (input) => {
      if (!rosterAvailable) throw new WorkerTrustError("invalid");
      return verifyUser(input);
    };
    transport.catalog = [await authorized(env, definition())];
    const host = new AcpHost(transport, {}, trust);
    hosts.push(host);
    host.setAvailable(true);
    await until(() => transport.reportCount > 0);
    expect(transport.reports).toEqual([]);
    rosterAvailable = true;
    await until(() => transport.reports.some((report) => report.agentId === "scripted"));
  });

  it("rechecks previously seen bindings after rollback and creator revocation", async () => {
    const env = await environment();
    const first = await signedBinding(env);
    const transport = new SignedTransport(env, first);
    const trust = fakeTrust(env);
    const signed = new AcpSigned(trust, transport);
    const input = {
      chat: CHAT,
      e2ee: transport.e2ee!,
      agentId: "scripted",
      profile: "native" as const,
      cwd: tmpdir(),
    };
    await signed.verifyBinding(input);
    input.e2ee.binding = await signedBinding(env, { version: 2 });
    await signed.verifyBinding(input);
    input.e2ee.binding = await signedBinding(env, {
      version: 2,
      scope: "shared",
      members: [env.member.userId],
    });
    await expect(signed.verifyBinding(input)).rejects.toThrow("ACP_FORBIDDEN");
    input.e2ee.binding = first;
    await expect(signed.verifyBinding(input)).rejects.toThrow("ACP_FORBIDDEN");

    input.e2ee.binding = await signedBinding(env, { version: 2 });
    trust.verifyUser = async () => null;
    await expect(signed.verifyBinding(input)).rejects.toThrow("ACP_FORBIDDEN");
  });

  it("rejects a captured command after recreating the verifier", async () => {
    const { env, transport } = await setup();
    const trust = fakeTrust(env);
    const command = await signedCommand(env, { kind: "cancel" });
    const id = transport.addSigned(command, "cancel");
    const claim = transport.claims.get(id)!;
    await new AcpSigned(trust, transport).verifyCommand(claim);
    await expect(new AcpSigned(trust, transport).verifyCommand(claim)).rejects.toThrow(
      "ACP_FORBIDDEN",
    );
  });

  it("refuses a close whose directory differs from the signed target", async () => {
    const { env, transport } = await setup();
    const trust = fakeTrust(env);
    const sessionId = "session-1";
    const target = {
      chat: CHAT,
      e2eeId: E2EE_ID,
      creatorUserId: env.creator.userId,
      agentId: "scripted",
      profile: "native" as const,
      cwd: tmpdir(),
      sessionId,
      binding: await signedBinding(env),
      sessionProof: {
        kind: "worker" as const,
        signature: toBase64Url(
          await trust.signObject({
            table: "acp_sessions",
            parent: CHAT,
            record: sessionId,
            field: "sessionId",
            object: utf8("scripted"),
          }),
        ),
      },
    };
    const close = async (cwd: string) => {
      const command = await signedCommand(env, {
        kind: "close",
        agentId: "scripted",
        profile: "native",
        sessionId,
        cwd,
      });
      const claim = transport.claims.get(transport.addSigned(command, "close"))!;
      return new AcpSigned(trust, transport).verifyCommand({ ...claim, target });
    };
    await expect(close("/elsewhere")).rejects.toThrow("ACP_FORBIDDEN");
    await expect(close(tmpdir())).resolves.toMatchObject({ sessionId });
  });

  it("fails a command signed by a key outside the roster and executes nothing", async () => {
    const { env, transport } = await setup();
    await startPaired(env, transport);
    const stranger = await user("stranger", "member");
    const command = transport.addSigned(
      await signedCommand(
        env,
        { kind: "prompt", prompt: [{ type: "text", text: "x" }] },
        { signer: stranger },
      ),
      "prompt",
    );
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)).toEqual({
      commandId: command,
      status: "failed",
      error: "ACP_UNSIGNED",
    });
    expect(transport.patches).toEqual([]);
  });

  it("refuses a command signed by a roster member outside the chat's audience", async () => {
    const { env, transport } = await setup();
    await startPaired(env, transport);
    const prompt: AcpCommandPayload = { kind: "prompt", prompt: [{ type: "text", text: "x" }] };
    const command = transport.addSigned(
      await signedCommand(env, prompt, { signer: env.member }),
      "prompt",
    );
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)?.error).toBe("ACP_FORBIDDEN");
    expect(transport.patches).toEqual([]);
  });

  it("refuses a binding signed by someone other than the chat's creator", async () => {
    const env = await environment();
    const transport = new SignedTransport(env, await signedBinding(env, { signer: env.member }));
    await startPaired(env, transport);
    const command = transport.addSigned(await signedCommand(env, { kind: "cancel" }), "cancel");
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)?.error).toBe("ACP_FORBIDDEN");
  });

  it("refuses a binding version lower than one it has already seen", async () => {
    const { env, transport } = await setup(undefined);
    transport.e2ee!.binding = await signedBinding(env, { version: 2 });
    await startPaired(env, transport);
    const accepted = transport.addSigned(await signedCommand(env, { kind: "cancel" }), "cancel");
    await until(() => transport.receipts.has(accepted));
    expect(transport.receipts.get(accepted)?.status).toBe("done");

    // The backend replays the creator's older, still validly signed binding.
    transport.e2ee!.binding = await signedBinding(env, { version: 1 });
    const rolledBack = transport.addSigned(await signedCommand(env, { kind: "cancel" }), "cancel");
    await until(() => transport.receipts.has(rolledBack));
    expect(transport.receipts.get(rolledBack)?.error).toBe("ACP_FORBIDDEN");
  });

  it("writes no frames for a chat key epoch that is not signed", async () => {
    const { env, transport } = await setup();
    transport.warm = true;
    transport.chatKeyUnsigned = true;
    await startPaired(env, transport);
    await until(() => transport.chatKeyCalls > 0);
    await delay(300);
    expect(transport.epochStarts).toEqual([]);
    expect(transport.frames).toEqual([]);
  });

  it("writes no frames for a chat key epoch that predates recipient binding", async () => {
    const { env, transport } = await setup();
    transport.warm = true;
    transport.chatKeyUnbound = true;
    await startPaired(env, transport);
    await until(() => transport.chatKeyCalls > 0);
    await delay(300);
    expect(transport.epochStarts).toEqual([]);
    expect(transport.frames).toEqual([]);
  });

  describe("chat key recipient binding", () => {
    async function keyFor(
      bound: SignedTransport["chatKeyBound"],
      options: { binding?: Parameters<typeof signedBinding>[1]; unbound?: boolean } = {},
    ) {
      const env = await environment();
      const transport = new SignedTransport(env, await signedBinding(env, options.binding));
      transport.chatKeyBound = bound;
      transport.chatKeyUnbound = options.unbound ?? false;
      const signed = new AcpSigned(fakeTrust(env), transport);
      const binding = await signed.verifyBinding({
        chat: CHAT,
        e2ee: transport.e2ee!,
        agentId: "scripted",
        profile: "native",
        cwd: tmpdir(),
      });
      return { env, signed, binding };
    }
    const shared = (members: string[]) => ({
      binding: { scope: "shared" as const, members: ["member-user"] },
      bound: { scope: "shared" as const, members },
    });

    it("returns the key only when bound to this chat, scope, creator and audience", async () => {
      const personal = await keyFor({});
      const key = await personal.signed.chatKey(personal.binding);
      expect(key.epoch).toBe(1);
      expect(Array.from(key.publicKey)).toEqual(Array.from(personal.env.chatKey.publicKey));

      const group = shared(["member-user"]);
      const sharedKey = await keyFor(group.bound, { binding: group.binding });
      await expect(sharedKey.signed.chatKey(sharedKey.binding)).resolves.toMatchObject({
        epoch: 1,
      });
    });

    it("refuses an epoch with no binding signature", async () => {
      const { signed, binding } = await keyFor({}, { unbound: true });
      await expect(signed.chatKey(binding)).rejects.toThrow("ACP_FORBIDDEN");
    });

    it("refuses a key whose binding names another chat, scope or creator", async () => {
      for (const bound of [
        { chatId: "other-chat" },
        { scope: "workspace" as const },
        { creatorId: "member-user" },
      ]) {
        const { signed, binding } = await keyFor(bound);
        await expect(signed.chatKey(binding)).rejects.toThrow("ACP_UNSIGNED");
      }
    });

    it("refuses a key bound to a different member list than the creator-signed audience", async () => {
      for (const members of [[], ["member-user", "extra-user"], ["other-user"]]) {
        const group = shared(members);
        const { signed, binding } = await keyFor(group.bound, { binding: group.binding });
        await expect(signed.chatKey(binding)).rejects.toThrow("ACP_FORBIDDEN");
      }
      // A personal-bound key replayed under a shared audience carries no member list at all.
      const replay = await keyFor({}, { binding: shared([]).binding });
      await expect(replay.signed.chatKey(replay.binding)).rejects.toThrow("ACP_FORBIDDEN");
    });
  });

  it("refuses a fork whose target is not the chat its issuer bound", async () => {
    const { env, transport } = await setup();
    await startPaired(env, transport);
    // Each case binds its own target chat: a chat's creator is pinned on first sight.
    const target = async (
      id: string,
      input: { chat?: string; creator?: User; signer?: User } = {},
    ): Promise<NonNullable<AcpClaim["forkTarget"]>> => ({
      chatId: input.chat ?? id,
      agentId: "scripted",
      profile: "native",
      backend: "host",
      cwd: tmpdir(),
      sessionId: null,
      status: "idle",
      epoch: 0,
      e2ee: {
        e2eeId: `e2ee-${id}`,
        keyEpoch: 1,
        rekey: false,
        creatorUserId: (input.creator ?? env.creator).userId,
        binding: await signedBinding(env, {
          chat: id,
          e2eeId: `e2ee-${id}`,
          creator: input.creator,
          signer: input.signer ?? input.creator,
        }),
        sessionProof: null,
      },
    });
    const fork = (targetChat: string) => signedCommand(env, { kind: "fork", targetChat });

    // The recorded target is a different chat than the one the command names.
    const wrongChat = transport.addSigned(
      await fork("wrong"),
      "fork",
      await target("wrong", { chat: "other" }),
    );
    // The target's binding belongs to another user than the one who issued the fork.
    const otherCreator = transport.addSigned(
      await fork("theirs"),
      "fork",
      await target("theirs", { creator: env.member }),
    );
    // The target binding is signed by someone other than its stated creator.
    const forgedBinding = transport.addSigned(
      await fork("forged"),
      "fork",
      await target("forged", { signer: env.member }),
    );
    // No target at all.
    const missing = transport.addSigned(await fork("missing"), "fork");
    for (const command of [wrongChat, otherCreator, forgedBinding, missing]) {
      await until(() => transport.receipts.has(command));
      expect(transport.receipts.get(command)?.error).toBe("ACP_FORBIDDEN");
    }
    expect(transport.patches).toEqual([]);

    // A target bound by the issuer passes authorization (the scripted agent may still fail the fork).
    const allowed = transport.addSigned(await fork("mine"), "fork", await target("mine"));
    await until(() => transport.receipts.has(allowed));
    expect(transport.receipts.get(allowed)?.error).not.toBe("ACP_FORBIDDEN");
  });
});

describe("paired ACP host and signed interactions", () => {
  async function pendingPermission() {
    const { env, transport } = await setup();
    await startPaired(env, transport);
    const command = transport.addSigned(
      await signedCommand(env, { kind: "prompt", prompt: [{ type: "text", text: "permission" }] }),
      "prompt",
    );
    await until(() => transport.opened.length === 1);
    const opened = transport.opened[0]!;
    expect(opened.sealed).toBeDefined();

    // The request is sealed to the chat key and signed by the Worker for clients.
    const box = fromBase64Url(opened.sealed.box);
    const request = JSON.parse(
      new TextDecoder().decode(
        await openBox({
          seed: env.chatKey.seed,
          box,
          aad: {
            table: "acp_interactions",
            workspace: WORKSPACE,
            parent: E2EE_ID,
            record: opened.key,
            field: "request",
          },
          pad: "content",
        }),
      ),
    ) as AcpInteractionRequest;
    expect(request.kind).toBe("permission");
    expect(
      await verify(
        env.worker.sign.publicKey,
        workerObjectStatement({
          workspaceId: WORKSPACE,
          workerId: WORKER_ID,
          table: "acp_interactions",
          parent: E2EE_ID,
          record: opened.key,
          field: "request",
          object: box,
        }),
        fromBase64Url(opened.sealed.signature),
      ),
    ).toBe(true);
    return { env, transport, command, opened };
  }

  it("reopens a forged answer and never answers the agent", async () => {
    const { env, transport, command, opened } = await pendingPermission();
    transport.publishAnswer({
      id: opened.id,
      chatId: CHAT,
      requestKey: opened.key,
      sealed: await sealedAnswer(env, {
        requestKey: opened.key,
        answer: { kind: "permission", optionId: "allow_once" },
        signature: "forged",
      }),
    });
    await until(() => transport.reopened.length === 1);
    expect(transport.reopened).toEqual([opened.id]);
    expect(transport.resolved).toEqual([]);
    expect(transport.receipts.has(command)).toBe(false);

    // A genuine answer afterwards still resolves the same request.
    transport.publishAnswer({
      id: opened.id,
      chatId: CHAT,
      requestKey: opened.key,
      sealed: await sealedAnswer(env, {
        requestKey: opened.key,
        answer: { kind: "permission", optionId: "allow_once" },
        signature: "valid",
      }),
    });
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)?.status).toBe("done");
  });

  it("reopens a validly signed answer that is invalid for the request", async () => {
    const { env, transport, command, opened } = await pendingPermission();
    transport.publishAnswer({
      id: opened.id,
      chatId: CHAT,
      requestKey: opened.key,
      sealed: await sealedAnswer(env, {
        requestKey: opened.key,
        answer: { kind: "permission", optionId: "an-option-that-was-never-offered" },
        signature: "valid",
      }),
    });
    await until(() => transport.reopened.length === 1);
    expect(transport.resolved).toEqual([]);
    expect(transport.receipts.has(command)).toBe(false);
  });
});

describe("paired ACP host with a signed prompt", () => {
  it("runs the turn and writes only ciphertext frames and sealed text", async () => {
    const { env, transport } = await setup();
    transport.warm = true;
    await startPaired(env, transport);
    const command = transport.addSigned(
      await signedCommand(env, { kind: "prompt", prompt: [{ type: "text", text: "hello" }] }),
      "prompt",
    );
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)).toEqual({ commandId: command, status: "done" });
    await until(() => transport.frames.length > 0 && transport.binding.status === "idle");

    // The new session ID is bound to the chat by the Worker's own proof.
    const created = transport.patches.find((patch) => patch.sessionId);
    expect(created?.sessionProof).toBeDefined();

    // Frames are bytes sealed under a Worker-signed capsule to the chat key.
    const start = transport.epochStarts.at(-1)!;
    expect(start.capsule).toBeDefined();
    expect(
      await verify(
        env.worker.sign.publicKey,
        workerObjectStatement({
          workspaceId: WORKSPACE,
          workerId: WORKER_ID,
          table: "acp_streams",
          parent: E2EE_ID,
          record: String(start.epoch),
          field: "capsule",
          object: fromBase64Url(start.capsule.capsule),
        }),
        fromBase64Url(start.capsule.signature),
      ),
    ).toBe(true);
    const capsuleKey = await openCapsule({
      seed: env.chatKey.seed,
      capsule: decodeCapsule(fromBase64Url(start.capsule.capsule)),
      aad: {
        table: "acp_streams",
        workspace: WORKSPACE,
        parent: E2EE_ID,
        record: String(start.epoch),
        field: "capsule",
      },
    });
    const ops: AcpOp[] = [];
    for (const { epoch, frame } of transport.frames) {
      expect(frame.payload).not.toContain("hello");
      const plaintext = await openWithCapsule({
        capsuleKey,
        envelope: fromBase64Url(frame.payload),
        aad: {
          table: "chat_frames",
          workspace: WORKSPACE,
          parent: E2EE_ID,
          record: `${epoch}:${frame.seqFrom}`,
          field: "payload",
        },
        pad: "content",
      });
      const opened = JSON.parse(new TextDecoder().decode(plaintext)) as {
        seqTo: number;
        kind: string;
        ops: AcpOp[];
      };
      expect(opened.seqTo).toBe(frame.seqTo);
      expect(opened.kind).toBe(frame.kind);
      ops.push(...opened.ops);
    }
    expect(JSON.stringify(ops)).toContain("hello");

    // Nothing the Worker wrote to the server carries the content, titles or errors in the clear.
    expect(JSON.stringify(transport.writes)).not.toContain("hello");
    expect(transport.patches.every((patch) => !("title" in patch) && !("error" in patch))).toBe(
      true,
    );
    expect(transport.patches.some((patch) => patch.sealedTitle)).toBe(true);
    expect(
      transport.syncs.every((sync) => sync.upserts.every((entry) => !("title" in entry))),
    ).toBe(true);
  });
});
