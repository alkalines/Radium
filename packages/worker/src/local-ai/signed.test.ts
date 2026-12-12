import { describe, expect, it } from "vitest";
import { localAiCommandKindSchema, type LocalAiCommandPayload } from "contracts/local-ai/contract";
import { z } from "zod";
import { localAiCommandStatement, sealBox, sign, toBase64Url, utf8 } from "radium-crypto";

import {
  environment,
  fakeTrust,
  WORKER_ID,
  WORKSPACE,
  type Environment,
  type User,
} from "../acp/test-pairing.js";
import { LocalAiRefusal, verifyLocalAiCommand, type LocalAiClaimLike } from "./signed.js";

/*
 * Verification against real keys (`test-pairing.ts`): the owner signs the exact local-AI statement
 * over a box sealed to the Worker, and every refusal is a fixed code with no engine action taken
 * (verification itself is the boundary tested here).
 */

let counter = 0;

/** A command as the server stores it: sealed to the Worker and signed by `signer`. */
async function signedLocalAi(
  env: Environment,
  command: unknown,
  options: {
    signer?: User;
    issuedAt?: number;
    clientId?: string;
    kind?: LocalAiCommandPayload["kind"];
  } = {},
): Promise<LocalAiClaimLike> {
  const signer = options.signer ?? env.owner;
  const clientId = options.clientId ?? `client-${++counter}`;
  const parsedKind = z.object({ kind: localAiCommandKindSchema }).safeParse(command);
  if (!parsedKind.success) throw new Error("Test command has no valid kind");
  const kind = options.kind ?? parsedKind.data.kind;
  const box = await sealBox({
    recipientPublicKey: env.worker.enc.publicKey,
    plaintext: utf8(JSON.stringify({ v: 1, issuedAt: options.issuedAt ?? Date.now(), command })),
    aad: {
      table: "local_ai_commands",
      workspace: WORKSPACE,
      parent: "",
      record: clientId,
      field: "payload",
    },
    pad: "content",
  });
  const signature = await sign(
    signer.sign.seed,
    localAiCommandStatement({
      workspaceId: WORKSPACE,
      workerId: WORKER_ID,
      kind,
      clientId,
      payload: box,
    }),
  );
  return {
    commandId: `cmd-${clientId}`,
    clientId,
    kind,
    signed: {
      clientId,
      payload: toBase64Url(box),
      signature: toBase64Url(signature),
      signerKeyId: signer.keyId,
    },
  };
}

const pull: LocalAiCommandPayload = {
  kind: "pull",
  engine: "ollama",
  reference: "llama3.1:8b",
};

describe("verifyLocalAiCommand", () => {
  it("accepts an owner-signed, sealed, fresh command", async () => {
    const env = await environment();
    const claim = await signedLocalAi(env, pull);
    await expect(verifyLocalAiCommand(fakeTrust(env), claim)).resolves.toEqual({
      clientId: claim.clientId,
      payload: pull,
    });
  });

  it("refuses a forged signature as unsigned", async () => {
    const env = await environment();
    const claim = await signedLocalAi(env, pull);
    // The owner key ID with a signature the member actually made: verification finds no signer.
    const forged = await sign(env.member.sign.seed, utf8("forged"));
    claim.signed.signature = toBase64Url(forged);
    await expect(verifyLocalAiCommand(fakeTrust(env), claim)).rejects.toMatchObject({
      code: "LOCAL_AI_UNSIGNED",
    });
    await expect(verifyLocalAiCommand(fakeTrust(env), claim)).rejects.toBeInstanceOf(
      LocalAiRefusal,
    );
  });

  it("refuses a member signer as forbidden even with a valid signature", async () => {
    const env = await environment();
    const claim = await signedLocalAi(env, pull, { signer: env.member });
    await expect(verifyLocalAiCommand(fakeTrust(env), claim)).rejects.toMatchObject({
      code: "LOCAL_AI_FORBIDDEN",
    });
  });

  it("refuses an expired command and one issued too far in the future", async () => {
    const env = await environment();
    const trust = fakeTrust(env);
    const expired = await signedLocalAi(env, pull, { issuedAt: Date.now() - 16 * 60_000 });
    await expect(verifyLocalAiCommand(trust, expired)).rejects.toMatchObject({
      code: "LOCAL_AI_EXPIRED",
    });
    const future = await signedLocalAi(env, pull, { issuedAt: Date.now() + 10 * 60_000 });
    await expect(verifyLocalAiCommand(trust, future)).rejects.toMatchObject({
      code: "LOCAL_AI_EXPIRED",
    });
  });

  it("accepts an aged queued refresh, guards its replay, and refuses a future-dated refresh", async () => {
    const env = await environment();
    const trust = fakeTrust(env);
    const refresh: LocalAiCommandPayload = { kind: "refresh" };
    const aged = await signedLocalAi(env, refresh, { issuedAt: Date.now() - 2 * 60 * 60_000 });
    await expect(verifyLocalAiCommand(trust, aged)).resolves.toEqual({
      clientId: aged.clientId,
      payload: refresh,
    });
    await expect(verifyLocalAiCommand(trust, aged)).rejects.toMatchObject({
      code: "LOCAL_AI_REPLAYED",
    });
    const future = await signedLocalAi(env, refresh, { issuedAt: Date.now() + 10 * 60_000 });
    await expect(verifyLocalAiCommand(trust, future)).rejects.toMatchObject({
      code: "LOCAL_AI_EXPIRED",
    });
  });

  it("refuses a replayed command the second time it is presented", async () => {
    const env = await environment();
    const trust = fakeTrust(env);
    const claim = await signedLocalAi(env, pull);
    await verifyLocalAiCommand(trust, claim);
    await expect(verifyLocalAiCommand(trust, claim)).rejects.toMatchObject({
      code: "LOCAL_AI_REPLAYED",
    });
  });

  it("refuses a malformed envelope payload and a kind mismatch as unsigned", async () => {
    const env = await environment();
    const trust = fakeTrust(env);
    const malformed = await signedLocalAi(env, { kind: "pull", engine: "ollama" });
    await expect(verifyLocalAiCommand(trust, malformed)).rejects.toMatchObject({
      code: "LOCAL_AI_UNSIGNED",
    });
    const mismatched = await signedLocalAi(env, pull, { kind: "load" });
    await expect(verifyLocalAiCommand(trust, mismatched)).rejects.toMatchObject({
      code: "LOCAL_AI_UNSIGNED",
    });
  });
});
