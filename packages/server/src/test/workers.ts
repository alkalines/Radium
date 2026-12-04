import { WORKER_PROOF_TYPE } from "contracts/worker/auth";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import {
  fingerprint,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  randomBytes,
  sign,
  toBase64Url,
  workerKeysStatement,
} from "radium-crypto";

import { appRouter } from "../trpc/router";
import { createTestContext } from "./auth";
import type { KeyedTeam } from "./chats";
import { fakeSealedKey } from "./e2ee";

/*
 * Worker test helpers: enrollment, access tokens and pairing as `packages/worker` performs them,
 * against the real procedures.
 */

export type Caller = ReturnType<typeof appRouter.createCaller>;

let anonymousCaller: Promise<Caller> | undefined;

/** A caller without a session or Worker token. */
function anonymous(): Promise<Caller> {
  anonymousCaller ??= createTestContext().then((context) => appRouter.createCaller(context));
  return anonymousCaller;
}

export const AUDIENCE = "http://localhost:3000";
export const randomKeyId = () => toBase64Url(randomBytes(16));

/** A Worker's machine key, signing challenge proofs as `packages/worker/src/auth/proof.ts` does. */
export async function machineKey() {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = (await exportJWK(publicKey)) as JWK & { x: string; y: string };
  return {
    publicKey: { kty: "EC" as const, crv: "P-256" as const, x: jwk.x, y: jwk.y },
    prove: (challengeId: string, audience = AUDIENCE) =>
      new SignJWT({ challengeId, aud: audience })
        .setProtectedHeader({ alg: "ES256", typ: WORKER_PROOF_TYPE })
        .setIssuedAt()
        .setExpirationTime("60s")
        .sign(privateKey),
  };
}

export type MachineKey = Awaited<ReturnType<typeof machineKey>>;

/** An enrolled Worker: its identity, a caller authenticated with a fresh access token. */
export type TestWorker = {
  id: string;
  keyId: string;
  workspaceId: string;
  key: MachineKey;
  token: string;
  caller: Caller;
};

export async function enroll(
  setup: { owner: { caller: Caller }; workspace: string },
  name = "Laptop",
): Promise<TestWorker & { enrollmentId: string }> {
  const bundle = await setup.owner.caller.workers.createEnrollment({
    workspace: setup.workspace,
    name,
  });
  const key = await machineKey();
  const requestId = crypto.randomUUID();
  const challenge = await (
    await anonymous()
  ).worker.auth.challenge({
    kind: "enroll",
    enrollmentId: bundle.enrollmentId,
    requestId,
    publicKey: key.publicKey,
  });
  if (challenge.audience !== AUDIENCE) throw new Error("Unexpected proof audience");
  const identity = await (
    await anonymous()
  ).worker.auth.complete({
    challengeId: challenge.challengeId,
    proof: await key.prove(challenge.challengeId),
    token: bundle.token,
  });
  if (!("workerId" in identity)) throw new Error("Expected an identity");
  const token = await accessToken(identity, key);
  return {
    id: identity.workerId,
    keyId: identity.keyId,
    workspaceId: identity.workspaceId,
    key,
    token,
    caller: await workerCaller(token),
    enrollmentId: bundle.enrollmentId,
  };
}

export async function accessToken(
  identity: { workerId: string; keyId: string; workspaceId: string },
  key: MachineKey,
): Promise<string> {
  const challenge = await (
    await anonymous()
  ).worker.auth.challenge({
    kind: "token",
    workspaceId: identity.workspaceId,
    workerId: identity.workerId,
    keyId: identity.keyId,
  });
  const issued = await (
    await anonymous()
  ).worker.auth.complete({
    challengeId: challenge.challengeId,
    proof: await key.prove(challenge.challengeId),
  });
  if (!("token" in issued)) throw new Error("Expected a token");
  return issued.token;
}

export async function workerCaller(token: string): Promise<Caller> {
  return appRouter.createCaller(
    await createTestContext(new Headers({ authorization: `Bearer ${token}` })),
  );
}

/** The Worker's E2EE keys published from a pairing, as `packages/worker/src/e2ee/pairing.ts` does. */
export async function publishKeys(worker: TestWorker, pairingId: string) {
  const encryption = await generateEncryptionKeyPair();
  const signing = await generateSigningKeyPair();
  const keyId = randomKeyId();
  const statement = workerKeysStatement({
    workspaceId: worker.workspaceId,
    workerId: worker.id,
    keyId,
    suite: 1,
    encryptionPublicKey: encryption.publicKey,
    signingPublicKey: signing.publicKey,
  });
  const input = {
    pairingId,
    keyId,
    suite: 1 as const,
    encryptionPublicKey: toBase64Url(encryption.publicKey),
    signingPublicKey: toBase64Url(signing.publicKey),
    selfSignature: toBase64Url(await sign(signing.seed, statement)),
    pairingMac: toBase64Url(randomBytes(32)),
  };
  await worker.caller.worker.publishKeys(input);
  return {
    input,
    encryptionSeed: encryption.seed,
    rosterEntry: {
      workerId: worker.id,
      keyId,
      fingerprint: await fingerprint({
        encryptionPublicKey: encryption.publicKey,
        signingPublicKey: signing.publicKey,
      }),
    },
  };
}

/** An owner-certified Worker in a keyed team: enrolled, paired, listed in the roster. */
export async function certifiedWorker(setup: KeyedTeam) {
  const pairingId = randomKeyId();
  const worker = await enroll(setup);
  await setup.owner.caller.e2ee.createWorkerPairing({
    workspace: setup.workspace,
    pairingId,
    sealedSecret: fakeSealedKey(),
    target: { kind: "worker", workerId: worker.id },
  });
  const keys = await publishKeys(worker, pairingId);
  await setup.owner.caller.e2ee.publishRoster({
    workspace: setup.workspace,
    roster: await setup.workspaceKeys.roster([setup.member.identity, setup.other.identity], {
      workers: [keys.rosterEntry],
    }),
  });
  return { ...worker, keys };
}
