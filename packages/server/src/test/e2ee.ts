import type { WorkspaceKeysInputWire } from "contracts/e2ee/keys";
import { eq } from "drizzle-orm";
import {
  CAPSULE_BYTES,
  EMPTY_ROSTER_ARCHIVE,
  type EncryptionKeyPair,
  fingerprint,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  grantStatement,
  randomBytes,
  sha256,
  type RosterEpoch,
  rosterStatement,
  sign,
  signRoster,
  toBase64Url,
  type WorkspaceKeyPurpose,
} from "radium-crypto";

import { newId } from "platform/db/id";
import { e2eeIdentities, e2eeWorkspaceEpochs } from "platform/db/schema/e2ee";
import { workspaces } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";

/** An account identity whose private keys the test holds, as a client would. */
export type TestIdentity = {
  userId: string;
  keyId: string;
  signingSeed: Uint8Array;
  signingPublicKey: Uint8Array;
  encryption: EncryptionKeyPair;
  fingerprint: string;
  recoveryWrapper: Uint8Array;
};

const randomKeyId = () => toBase64Url(randomBytes(16));

/**
 * Inserts an identity row for `userId` with real signing and encryption keys (`secrets` and the
 * wrappers are random bytes of the right length: the server never opens them).
 */
export async function createIdentity(
  db: Database,
  userId: string,
  status: "active" | "pending" | "retired" = "active",
): Promise<TestIdentity> {
  const [signing, encryption] = await Promise.all([
    generateSigningKeyPair(),
    generateEncryptionKeyPair(),
  ]);
  const keyId = randomKeyId();
  const recoveryWrapper = randomBytes(79);
  await db.insert(e2eeIdentities).values({
    id: newId(),
    userId,
    keyId,
    suite: 1,
    encryptionPublicKey: Buffer.from(encryption.publicKey),
    signingPublicKey: Buffer.from(signing.publicKey),
    secrets: Buffer.from(randomBytes(111)),
    selfSignature: Buffer.from(randomBytes(64)),
    recoveryWrapper: Buffer.from(recoveryWrapper),
    status,
    retiredAt: status === "retired" ? new Date() : null,
  });
  return {
    userId,
    keyId,
    signingSeed: signing.seed,
    signingPublicKey: signing.publicKey,
    encryption,
    fingerprint: await fingerprint({
      encryptionPublicKey: encryption.publicKey,
      signingPublicKey: signing.publicKey,
    }),
    recoveryWrapper,
  };
}

/** A sealed seed of the right shape; the server cannot open it, so its content is irrelevant. */
export function fakeSealedKey(): string {
  return toBase64Url(randomBytes(CAPSULE_BYTES + 48));
}

/** A grant of `purpose` of `epoch` to `recipient`, signed by `granter`, in wire form. */
export async function signedGrant(input: {
  workspaceId: string;
  epoch: number;
  purpose: WorkspaceKeyPurpose;
  granter: TestIdentity;
  recipient: Pick<TestIdentity, "userId" | "keyId">;
  sealed?: string;
}) {
  const sealed = input.sealed ?? fakeSealedKey();
  const signature = await sign(
    input.granter.signingSeed,
    grantStatement({
      workspaceId: input.workspaceId,
      epoch: input.epoch,
      purpose: input.purpose,
      recipientUserId: input.recipient.userId,
      recipientKeyId: input.recipient.keyId,
      sealed: Uint8Array.from(Buffer.from(sealed, "base64url")),
    }),
  );
  return {
    epoch: input.epoch,
    purpose: input.purpose,
    userId: input.recipient.userId,
    recipientKeyId: input.recipient.keyId,
    granterKeyId: input.granter.keyId,
    sealed,
    signature: toBase64Url(signature),
  };
}

/**
 * The owner's client side of one workspace's keys: creates epochs with the owner's grants and
 * signs v3 rosters over every epoch so far, as `lib/crypto/workspace-keys.ts` does.
 */
export class TestWorkspaceKeys {
  epoch = 0;
  rosterVersion = 0;
  readonly epochs: RosterEpoch[] = [];
  readonly memberKeys = new Map<number, string>();
  /** Owner seeds by epoch, so tests can open content sealed to the owner key. */
  readonly ownerSeeds = new Map<number, Uint8Array>();

  constructor(
    readonly workspaceId: string,
    readonly owner: TestIdentity,
  ) {}

  /** A roster of the current epoch listing `members` (never the owner), one version newer. */
  async roster(members: TestIdentity[], options: { workers?: unknown[] } = {}) {
    this.rosterVersion += 1;
    const signed = await signRoster(
      {
        workspace: this.workspaceId,
        version: this.rosterVersion,
        epoch: this.epoch,
        owner: {
          userId: this.owner.userId,
          keyId: this.owner.keyId,
          fingerprint: this.owner.fingerprint,
        },
        epochs: this.epochs,
        archive: EMPTY_ROSTER_ARCHIVE,
        members: members.map((member) => ({
          userId: member.userId,
          keyId: member.keyId,
          fingerprint: member.fingerprint,
        })),
        workers: [],
      },
      this.owner.signingSeed,
    );
    let body = signed.body;
    let signature = signed.signature;
    if (options.workers) {
      const parsed = JSON.parse(new TextDecoder().decode(body));
      parsed.workers = options.workers;
      body = new TextEncoder().encode(JSON.stringify(parsed));
      signature = await sign(
        this.owner.signingSeed,
        rosterStatement({ workspaceId: this.workspaceId, body }),
      );
    }
    return {
      version: signed.version,
      body: toBase64Url(body),
      signature: toBase64Url(signature),
      signerKeyId: signed.signerKeyId,
    };
  }

  /** The next epoch with owner grants (and member grants to `members`) and its roster. */
  async next(members: TestIdentity[]): Promise<WorkspaceKeysInputWire> {
    const epoch = this.epoch + 1;
    const [member, owner] = await Promise.all([
      generateEncryptionKeyPair(),
      generateEncryptionKeyPair(),
    ]);
    const memberKeyId = randomKeyId();
    const ownerKeyId = randomKeyId();
    this.epoch = epoch;
    this.memberKeys.set(epoch, memberKeyId);
    this.ownerSeeds.set(epoch, owner.seed);
    this.epochs.push({
      epoch,
      memberKeyId,
      memberKeyHash: toBase64Url(await sha256(member.publicKey)),
      ownerKeyId,
      ownerKeyHash: toBase64Url(await sha256(owner.publicKey)),
    });
    const grant = (purpose: WorkspaceKeyPurpose, recipient: TestIdentity) =>
      signedGrant({
        workspaceId: this.workspaceId,
        epoch,
        purpose,
        granter: this.owner,
        recipient,
      });
    return {
      epoch: {
        epoch,
        suite: 1,
        memberKeyId,
        memberPublicKey: toBase64Url(member.publicKey),
        ownerKeyId,
        ownerPublicKey: toBase64Url(owner.publicKey),
      },
      grants: await Promise.all([
        grant("member", this.owner),
        grant("owner", this.owner),
        ...members.map((recipient) => grant("member", recipient)),
      ]),
      roster: await this.roster(members),
    };
  }
}

/** Deterministic member key id of a fake epoch (`useKeyEpoch`), for sealing test names to it. */
export function testMemberKeyId(workspaceId: string, epoch: number): string {
  const digest = new Bun.CryptoHasher("sha256").update(`${workspaceId}:${epoch}`).digest();
  return toBase64Url(new Uint8Array(digest).subarray(0, 16));
}

/**
 * Moves a workspace to key epoch `epoch` without real keys: inserts public epoch rows up to it
 * (member key id from {@link testMemberKeyId}) and sets `key_epoch`. For tests of features that
 * only need a keyed workspace.
 */
export async function useKeyEpoch(db: Database, workspaceId: string, epoch: number) {
  const [workspace] = await db
    .select({ ownerId: workspaces.ownerId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!workspace) throw new Error("No such workspace");
  const publicKey = Buffer.from(randomBytes(1216));
  await db
    .insert(e2eeWorkspaceEpochs)
    .values(
      Array.from({ length: epoch }, (_, index) => ({
        id: newId(),
        workspaceId,
        epoch: index + 1,
        suite: 1,
        memberKeyId: testMemberKeyId(workspaceId, index + 1),
        memberPublicKey: publicKey,
        ownerKeyId: randomKeyId(),
        ownerPublicKey: publicKey,
        createdBy: workspace.ownerId,
      })),
    )
    .onConflictDoNothing();
  await db.update(workspaces).set({ keyEpoch: epoch }).where(eq(workspaces.id, workspaceId));
}
