import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  createAccountKeys,
  EMPTY_ROSTER_ARCHIVE,
  fingerprint,
  fromBase64Url,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  identitySelfSignature,
  randomBytes,
  sealBox,
  sha256,
  sign,
  signRoster,
  toBase64Url,
  workerKeysStatement,
  workerPairingMac,
  type RosterWorker,
} from "radium-crypto";
import type { RouterInputs } from "@/lib/trpc";
import { keyManager } from "./key-manager";
import { configureCryptoClient } from "./runtime";
import { fakeServerClient } from "./test-server";
import { trust } from "./trust-store";
import {
  createWorkerReenrollmentCode,
  syncWorkerCertificates,
  verifiedWorkerKeys,
  workerPairingStates,
  type WorkerKeyRow,
} from "./workers";

/** A Worker's published key row, its pairing MAC made with `secret`. */
async function publishedRow(
  secret: Uint8Array,
  { workspaceId = "workspace", workerId = "worker" } = {},
): Promise<WorkerKeyRow & { entry: RosterWorker }> {
  const encryption = await generateEncryptionKeyPair();
  const signing = await generateSigningKeyPair();
  const keyId = toBase64Url(randomBytes(16));
  const statement = workerKeysStatement({
    workspaceId,
    workerId,
    keyId,
    suite: 1,
    encryptionPublicKey: encryption.publicKey,
    signingPublicKey: signing.publicKey,
  });
  const print = await fingerprint({
    encryptionPublicKey: encryption.publicKey,
    signingPublicKey: signing.publicKey,
  });
  return {
    workerId,
    keyId,
    suite: 1,
    encryptionPublicKey: toBase64Url(encryption.publicKey),
    signingPublicKey: toBase64Url(signing.publicKey),
    selfSignature: toBase64Url(await sign(signing.seed, statement)),
    pairingMac: toBase64Url(await workerPairingMac(secret, statement)),
    pairingId: toBase64Url(randomBytes(16)),
    createdAt: 1,
    entry: { workerId, keyId, fingerprint: print },
  };
}

describe("Worker certification", () => {
  afterEach(() => mock.restore());

  test("refuses a key row whose pairing MAC was made with another secret", async () => {
    const secret = randomBytes(32);
    const row = await publishedRow(secret);
    const keys = await verifiedWorkerKeys({ workspaceId: "workspace", row, pairingSecret: secret });
    expect(keys.keyId).toBe(row.keyId);

    // A server that substitutes its own keys can sign them, but only with another secret's MAC.
    const substituted = await publishedRow(randomBytes(32));
    await expect(
      verifiedWorkerKeys({ workspaceId: "workspace", row: substituted, pairingSecret: secret }),
    ).rejects.toThrow("pairing proof");
    // The MAC also binds the workspace and Worker the keys were published for.
    await expect(
      verifiedWorkerKeys({ workspaceId: "other", row, pairingSecret: secret }),
    ).rejects.toThrow();
  });

  test("the owner's sync certifies paired Workers, keeps certified ones and drops revoked ones", async () => {
    const workspace = "certify-workers";
    const owner = await createAccountKeys();
    const ownerKeyId = toBase64Url(owner.identity.keyId);
    const ownerPrint = await fingerprint({
      encryptionPublicKey: owner.identity.encryption.publicKey,
      signingPublicKey: owner.identity.signing.publicKey,
    });
    const memberPublicKey = randomBytes(1216);
    const ownerPublicKey = randomBytes(1216);
    const epoch = {
      epoch: 1,
      suite: 1,
      memberKeyId: toBase64Url(randomBytes(16)),
      memberPublicKey: toBase64Url(memberPublicKey),
      ownerKeyId: toBase64Url(randomBytes(16)),
      ownerPublicKey: toBase64Url(ownerPublicKey),
      createdBy: "owner",
      createdAt: 1,
      rosterArchiveHash: null,
    };

    const at = { workspaceId: workspace };
    const certified = await publishedRow(randomBytes(32), { ...at, workerId: "certified" });
    const revoked = await publishedRow(randomBytes(32), { ...at, workerId: "revoked" });
    const secret = randomBytes(32);
    const paired = await publishedRow(secret, { ...at, workerId: "paired" });
    // Keys a server substituted after the owner's pairing: their MAC uses another secret.
    const forged = await publishedRow(randomBytes(32), { ...at, workerId: "forged" });
    const sealedSecret = async (pairingId: string, plaintext: Uint8Array) =>
      toBase64Url(
        await sealBox({
          recipientPublicKey: owner.identity.encryption.publicKey,
          plaintext,
          aad: {
            table: "e2ee_worker_pairings",
            workspace,
            parent: "owner",
            record: pairingId,
            field: "secret",
          },
          pad: "none",
        }),
      );
    const pairings = [
      {
        pairingId: paired.pairingId,
        workerId: null,
        sealedSecret: await sealedSecret(paired.pairingId, secret),
        expiresAt: 1,
      },
      {
        pairingId: forged.pairingId,
        workerId: "forged",
        sealedSecret: await sealedSecret(forged.pairingId, randomBytes(32)),
        expiresAt: 1,
      },
    ];
    const roster = await signRoster(
      {
        workspace,
        version: 2,
        epoch: 1,
        owner: { userId: "owner", keyId: ownerKeyId, fingerprint: ownerPrint },
        archive: { ...EMPTY_ROSTER_ARCHIVE },
        epochs: [
          {
            epoch: 1,
            memberKeyId: epoch.memberKeyId,
            memberKeyHash: toBase64Url(await sha256(memberPublicKey)),
            ownerKeyId: epoch.ownerKeyId,
            ownerKeyHash: toBase64Url(await sha256(ownerPublicKey)),
          },
        ],
        members: [],
        workers: [certified.entry, revoked.entry],
      },
      owner.identity.signing.seed,
    );
    const selfSignature = await identitySelfSignature(owner.identity);
    const published: { body: string }[] = [];

    spyOn(keyManager, "getSnapshot").mockImplementation(() => ({
      state: "unlocked",
      userId: "owner",
      keyId: ownerKeyId,
      fingerprint: ownerPrint,
    }));
    spyOn(keyManager, "useAmk").mockImplementation(async (fn) => fn(owner.amk, owner.identity));
    spyOn(trust, "check").mockImplementation(async () => "self");
    const pin = spyOn(trust, "pin").mockImplementation(async () => {});
    configureCryptoClient(
      fakeServerClient(async ({ path, input }) => {
        switch (path) {
          case "e2ee.identityKeys":
            return [
              {
                userId: "owner",
                keyId: ownerKeyId,
                suite: owner.identity.suite,
                encryptionPublicKey: toBase64Url(owner.identity.encryption.publicKey),
                signingPublicKey: toBase64Url(owner.identity.signing.publicKey),
                selfSignature: toBase64Url(selfSignature),
              },
            ];
          case "e2ee.workspaceKeyState":
            return {
              role: "owner",
              ownerId: "owner",
              keyEpoch: 1,
              epochs: [epoch],
              roster: {
                version: roster.version,
                body: toBase64Url(roster.body),
                signature: toBase64Url(roster.signature),
                signerKeyId: roster.signerKeyId,
              },
              myGrants: [],
              members: [{ userId: "owner", role: "owner", keyId: ownerKeyId, grantedEpoch: null }],
              joinRequests: [],
              phrase: null,
              invites: [],
            };
          // The server lists keys of active Workers only: the revoked one's are gone.
          case "e2ee.workerKeys":
            return [certified, paired, forged];
          case "e2ee.workerPairings":
            return pairings;
          case "workers.list":
            return ["certified", "revoked", "paired", "forged"].map((workerId) => ({
              workerId,
              status: workerId === "revoked" ? "revoked" : "active",
            }));
          case "e2ee.publishRoster": {
            // The fake receives exactly what the client sent for this procedure.
            const sent = input as RouterInputs["e2ee"]["publishRoster"];
            published.push(sent.roster);
            return null;
          }
        }
        throw new Error(`Unexpected call ${path}`);
      }),
    );

    const states = await workerPairingStates(workspace);
    expect(Object.fromEntries(states)).toEqual({
      certified: "paired",
      paired: "paired",
      forged: "failed",
    });

    await syncWorkerCertificates(workspace);
    expect(published).toHaveLength(1);
    const body: { version: number; workers: RosterWorker[] } = JSON.parse(
      new TextDecoder().decode(fromBase64Url(published[0]!.body)),
    );
    expect(body.version).toBe(3);
    expect(body.workers).toEqual([certified.entry, paired.entry]);
    // The newly certified Worker is pinned before the roster lists it; the forged one is not.
    expect(pin.mock.calls.map(([pinKey]) => pinKey)).toEqual(["worker:paired"]);
  });
});

describe("Worker re-enrollment codes", () => {
  afterEach(() => mock.restore());

  test("builds a v4 code pinning the Worker, with the pairing targeted at it", async () => {
    const workspace = "reenroll-code";
    const owner = await createAccountKeys();
    const ownerKeyId = toBase64Url(owner.identity.keyId);
    const ownerPrint = await fingerprint({
      encryptionPublicKey: owner.identity.encryption.publicKey,
      signingPublicKey: owner.identity.signing.publicKey,
    });
    const memberPublicKey = randomBytes(1216);
    const ownerPublicKey = randomBytes(1216);
    const epoch = {
      epoch: 1,
      suite: 1,
      memberKeyId: toBase64Url(randomBytes(16)),
      memberPublicKey: toBase64Url(memberPublicKey),
      ownerKeyId: toBase64Url(randomBytes(16)),
      ownerPublicKey: toBase64Url(ownerPublicKey),
      createdBy: "owner",
      createdAt: 1,
      rosterArchiveHash: null,
    };
    const roster = await signRoster(
      {
        workspace,
        version: 2,
        epoch: 1,
        owner: { userId: "owner", keyId: ownerKeyId, fingerprint: ownerPrint },
        archive: { ...EMPTY_ROSTER_ARCHIVE },
        epochs: [
          {
            epoch: 1,
            memberKeyId: epoch.memberKeyId,
            memberKeyHash: toBase64Url(await sha256(memberPublicKey)),
            ownerKeyId: epoch.ownerKeyId,
            ownerKeyHash: toBase64Url(await sha256(ownerPublicKey)),
          },
        ],
        members: [],
        workers: [],
      },
      owner.identity.signing.seed,
    );
    const selfSignature = await identitySelfSignature(owner.identity);
    const bundle = {
      serverUrl: "https://radium.example",
      enrollmentId: "reenroll-enrollment",
      token: toBase64Url(randomBytes(32)),
      expiresAt: 2_000_000_000_000,
    };
    const calls: { path: string; input: unknown }[] = [];

    spyOn(keyManager, "getSnapshot").mockImplementation(() => ({
      state: "unlocked",
      userId: "owner",
      keyId: ownerKeyId,
      fingerprint: ownerPrint,
    }));
    spyOn(keyManager, "useAmk").mockImplementation(async (fn) => fn(owner.amk, owner.identity));
    spyOn(trust, "check").mockImplementation(async () => "self");
    configureCryptoClient(
      fakeServerClient(async ({ path, input }) => {
        calls.push({ path, input });
        switch (path) {
          case "e2ee.identityKeys":
            return [
              {
                userId: "owner",
                keyId: ownerKeyId,
                suite: owner.identity.suite,
                encryptionPublicKey: toBase64Url(owner.identity.encryption.publicKey),
                signingPublicKey: toBase64Url(owner.identity.signing.publicKey),
                selfSignature: toBase64Url(selfSignature),
              },
            ];
          case "e2ee.workspaceKeyState":
            return {
              role: "owner",
              ownerId: "owner",
              keyEpoch: 1,
              epochs: [epoch],
              roster: {
                version: roster.version,
                body: toBase64Url(roster.body),
                signature: toBase64Url(roster.signature),
                signerKeyId: roster.signerKeyId,
              },
              myGrants: [],
              members: [{ userId: "owner", role: "owner", keyId: ownerKeyId, grantedEpoch: null }],
              joinRequests: [],
              phrase: null,
              invites: [],
            };
          case "workers.createReenrollment":
            return bundle;
          case "e2ee.createWorkerPairing":
            return { expiresAt: bundle.expiresAt + 60_000 };
        }
        throw new Error(`Unexpected call ${path}`);
      }),
    );

    const result = await createWorkerReenrollmentCode(workspace, "worker-1");
    expect(result.enrollmentId).toBe(bundle.enrollmentId);
    expect(result.expiresAt).toBe(bundle.expiresAt);

    const mint = calls.find(({ path }) => path === "workers.createReenrollment");
    expect(mint?.input).toEqual({ workspace, workerId: "worker-1" });
    const pairing = calls.find(({ path }) => path === "e2ee.createWorkerPairing");
    const pairingInput = pairing?.input as RouterInputs["e2ee"]["createWorkerPairing"];
    expect(pairingInput.workspace).toBe(workspace);
    expect(pairingInput.target).toEqual({ kind: "worker", workerId: "worker-1" });

    expect(result.code.startsWith("radium-worker-v4.")).toBe(true);
    const decoded: Record<string, unknown> = JSON.parse(
      new TextDecoder().decode(fromBase64Url(result.code.slice("radium-worker-v4.".length))),
    );
    expect(decoded).toMatchObject({
      version: 4,
      kind: "reenroll",
      workerId: "worker-1",
      serverUrl: bundle.serverUrl,
      enrollmentId: bundle.enrollmentId,
      token: bundle.token,
      expiresAt: bundle.expiresAt,
      pairingId: pairingInput.pairingId,
      owner: { userId: "owner", keyId: ownerKeyId, fingerprint: ownerPrint },
    });
    expect(decoded.secret as string).toHaveLength(43);
    expect(Object.keys(decoded).sort()).toEqual([
      "enrollmentId",
      "expiresAt",
      "kind",
      "owner",
      "pairingId",
      "secret",
      "serverUrl",
      "token",
      "version",
      "workerId",
    ]);
  });
});
