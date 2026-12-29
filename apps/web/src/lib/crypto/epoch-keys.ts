import type { ChatScope } from "contracts/chatroom/chat";
import {
  chatKeyBindingStatement,
  chatKeyStatement,
  CryptoError,
  DASHBOARD_AAD_TABLES,
  dashboardKeyBindingStatement,
  dashboardKeyStatement,
  encryptionPublicKeyFromSeed,
  equalBytes,
  openBox,
  sealBox,
  sign,
  toBase64Url,
  verify,
} from "radium-crypto";
import type { RouterInputs, RouterOutputs } from "@/lib/trpc";
import { keyManager, KeysLockedError } from "./key-manager";
import { getOwnPublicKey } from "./public-keys";
import {
  bytes,
  cryptoClient,
  currentUserId,
  onSecretsCleared,
  secretGeneration,
  wire,
} from "./runtime";
import { requestIdentityTrust } from "./trust-requests";
import { trust, type PublicIdentity } from "./trust-store";
import {
  getCurrentMemberPublicKey,
  getMemberKey,
  trustedIdentity,
  TrustRequiredError,
  verifyWorkspaceState,
} from "./workspace-keys";

/*
 * Key epochs of everything with an audience of its own: chats and dashboards. An epoch is a key
 * pair signed by whoever made it, bound to one object and one audience, and sealed ("wrapped") to
 * each recipient. `chat-keys.ts` and `dashboard-keys.ts` decide when a new one starts.
 */

type EpochInput = RouterInputs["chats"]["create"]["keys"]["epoch"];
/** A seed sealed to a workspace epoch or one identity. `chatEpoch` is the object's epoch. */
export type WrapWire = RouterInputs["chats"]["create"]["keys"]["wraps"][number];
/** A served wrap row. */
export type WrapRowWire = RouterOutputs["e2ee"]["chatKeys"]["wraps"][number];
/** A served epoch row. */
export type EpochRow = RouterOutputs["e2ee"]["chatKeys"]["epochs"][number];

/**
 * The declared audience a binding signature covers: scope, creator and, for a shared object only,
 * its raw picked members in canonical order.
 */
export type KeyPolicy = { scope: ChatScope; creatorId: string; members: string[] };

type EpochFields = {
  workspaceId: string;
  e2eeId: string;
  epoch: number;
  keyId: string;
  suite: number;
  publicKey: Uint8Array;
};

/** What differs between a chat's and a dashboard's keys: signed labels and wrap AAD. */
export type EpochKind = {
  name: "Chat" | "Dashboard";
  /** AAD table of its wraps. */
  wrapTable: string;
  statement: (epoch: EpochFields) => Uint8Array;
  binding: (epoch: EpochFields, id: string, policy: KeyPolicy) => Uint8Array;
};

export const chatEpochs: EpochKind = {
  name: "Chat",
  wrapTable: "e2ee_chat_key_wraps",
  statement: ({ e2eeId, ...epoch }) => chatKeyStatement({ ...epoch, chatE2eeId: e2eeId }),
  binding: ({ e2eeId, ...epoch }, chatId, policy) =>
    chatKeyBindingStatement({ ...epoch, ...policy, chatId, chatE2eeId: e2eeId }),
};

export const dashboardEpochs: EpochKind = {
  name: "Dashboard",
  wrapTable: DASHBOARD_AAD_TABLES.keyWraps,
  statement: ({ e2eeId, ...epoch }) => dashboardKeyStatement({ ...epoch, dashboardE2eeId: e2eeId }),
  binding: ({ e2eeId, ...epoch }, dashboardId, policy) =>
    dashboardKeyBindingStatement({ ...epoch, ...policy, dashboardId, dashboardE2eeId: e2eeId }),
};

/** One chat or dashboard as the server serves its key state. */
export type KeyedObject = {
  kind: EpochKind;
  id: string;
  workspaceId: string;
  e2eeId: string;
  policy: KeyPolicy;
  wraps: WrapRowWire[];
  /** The self-authenticated identity that signed an epoch; it is not trusted yet. */
  signer: (signerKeyId: string, epoch: number) => Promise<PublicIdentity | undefined>;
};

export function keyPolicy(
  scope: ChatScope,
  creatorId: string,
  members: readonly string[] = [],
): KeyPolicy {
  return { scope, creatorId, members: scope === "shared" ? [...new Set(members)].sort() : [] };
}

const policyKey = (policy: KeyPolicy) =>
  JSON.stringify([policy.scope, policy.creatorId, policy.members]);
export const samePolicy = (a: KeyPolicy, b: KeyPolicy) => policyKey(a) === policyKey(b);

export const epochKey = (id: string, epoch: number) => `${id}:${epoch}`;

/** Epochs whose binding and signer authority this session verified. */
const verifiedBindings = new Map<string, string>();
onSecretsCleared(() => verifiedBindings.clear());

/** Exactly what a verified binding covered: the signed row and the policy it was checked against. */
function bindingFingerprint(
  row: Pick<EpochInput, "keyId" | "publicKey"> & {
    signerKeyId?: string | null;
    bindingSignature?: string | null;
  },
  policy: KeyPolicy,
): string {
  return JSON.stringify([
    row.signerKeyId ?? null,
    row.keyId,
    row.publicKey,
    row.bindingSignature ?? null,
    policyKey(policy),
  ]);
}

/** Records an epoch this device just bound itself, so it is not verified again. */
export function rememberBinding(
  kind: EpochKind,
  id: string,
  row: Parameters<typeof bindingFingerprint>[0] & { epoch: number },
  policy: KeyPolicy,
): void {
  verifiedBindings.set(`${kind.name}:${epochKey(id, row.epoch)}`, bindingFingerprint(row, policy));
}

/** Signs an epoch with this account's identity and, with `bound`, binds it to an object. */
export async function signEpoch(
  kind: EpochKind,
  epoch: EpochFields,
  bound?: { id: string; policy: KeyPolicy },
): Promise<
  Required<Pick<EpochInput, "signerKeyId" | "signature">> &
    Pick<EpochInput, "bindingSignature" | "bindingMembers">
> {
  return keyManager.useAmk(async (_, identity) => {
    const { seed } = identity.signing;
    return {
      signerKeyId: toBase64Url(identity.keyId),
      signature: wire(await sign(seed, kind.statement(epoch))),
      ...(bound
        ? {
            bindingSignature: wire(await sign(seed, kind.binding(epoch, bound.id, bound.policy))),
            ...(bound.policy.scope === "shared" ? { bindingMembers: bound.policy.members } : {}),
          }
        : {}),
    };
  });
}

/** Verifies an epoch's signature before any of its wraps is opened. */
export async function verifyEpoch(
  kind: EpochKind,
  epoch: EpochFields,
  signature: Uint8Array,
  signingPublicKey: Uint8Array,
): Promise<void> {
  if (!(await verify(signingPublicKey, kind.statement(epoch), signature)))
    throw new CryptoError("DECRYPT_FAILED", `${kind.name} key signature failed`);
}

/**
 * `trustedIdentity`, but a first-contact or changed key opens the Window's trust prompt and waits
 * for the user's decision instead of failing the operation outright. Denial (or a lock) still
 * throws, so nothing is sealed to an unapproved key.
 */
async function approvedIdentity(workspaceId: string, userId: string): Promise<PublicIdentity> {
  try {
    return await trustedIdentity(workspaceId, userId);
  } catch (error) {
    if (!(error instanceof TrustRequiredError)) throw error;
    await requestIdentityTrust(error.identity, error.trustState);
    return await trustedIdentity(workspaceId, userId);
  }
}

/**
 * Authenticates the active identity that signed an epoch: this account or the object's creator by
 * pin, anyone else through the roster or an explicit approval of exactly that key.
 */
async function activeSigner(
  workspaceId: string,
  creatorId: string,
  identity: PublicIdentity,
): Promise<PublicIdentity | undefined> {
  if (identity.userId === currentUserId() || identity.userId === creatorId) {
    const signerTrust = await trust.check(identity.userId, identity);
    if (signerTrust === "first-contact" || signerTrust === "changed") {
      await requestIdentityTrust(identity, signerTrust);
    }
    return identity;
  }
  const candidate = await approvedIdentity(workspaceId, identity.userId);
  return candidate.keyId === identity.keyId ? candidate : undefined;
}

/**
 * Who receives a new epoch. A workspace object seals to the workspace key. A personal or shared
 * one seals to its creator and a shared one's picked members, each only while still a workspace
 * user, exactly as the server's `validateWraps` requires: a creator or member who left keeps the
 * history they held but never receives a new epoch, even while a removal batch has not yet deleted
 * their membership row. `withoutKeys` lists recipients that have no active identity yet.
 */
export type KeyAudience =
  | { scope: "workspace" }
  | { scope: "personal" | "shared"; recipients: string[]; withoutKeys: string[] };

export async function keyAudience(workspaceId: string, policy: KeyPolicy): Promise<KeyAudience> {
  if (policy.scope === "workspace") return { scope: "workspace" };
  const ownId = currentUserId();
  const candidates = [...new Set([policy.creatorId, ...policy.members])];
  if (candidates.every((userId) => userId === ownId)) {
    return { scope: policy.scope, recipients: candidates, withoutKeys: [] };
  }
  const workspace = await cryptoClient().e2ee.workspaceKeyState.query({ workspace: workspaceId });
  // Workspace users are the owner and explicit members; `keyId` is their active identity, if any.
  // A removal racing this read makes the server refuse the wraps; nothing is sealed to a leaver.
  const keyIds = new Map(workspace.members.map((member) => [member.userId, member.keyId]));
  const recipients = candidates.filter((userId) => userId === ownId || keyIds.has(userId));
  return {
    scope: policy.scope,
    recipients,
    withoutKeys: recipients.filter((userId) => userId !== ownId && !keyIds.get(userId)),
  };
}

/** Seals one epoch's seed to everyone in `audience`. */
export async function wrapSeed(input: {
  kind: EpochKind;
  workspaceId: string;
  e2eeId: string;
  epoch: number;
  seed: Uint8Array;
  audience: KeyAudience;
}): Promise<WrapWire[]> {
  const sealTo = async (recipientPublicKey: Uint8Array, recipientKeyId: string) =>
    wire(
      await sealBox({
        recipientPublicKey,
        plaintext: input.seed,
        aad: {
          table: input.kind.wrapTable,
          workspace: input.workspaceId,
          parent: input.e2eeId,
          record: String(input.epoch),
          field: recipientKeyId,
        },
        pad: "none",
      }),
    );
  if (input.audience.scope === "workspace") {
    const key = await getCurrentMemberPublicKey(input.workspaceId);
    if (!key) throw new KeysLockedError();
    return [
      {
        chatEpoch: input.epoch,
        recipient: "workspace",
        workspaceEpoch: key.epoch,
        recipientKeyId: key.keyId,
        sealed: await sealTo(key.publicKey, key.keyId),
      },
    ];
  }
  const ownId = currentUserId();
  return Promise.all(
    input.audience.recipients.map(async (userId) => {
      const identity =
        userId === ownId
          ? await getOwnPublicKey()
          : await approvedIdentity(input.workspaceId, userId);
      return {
        chatEpoch: input.epoch,
        recipient: "identity" as const,
        userId,
        recipientKeyId: identity.keyId,
        sealed: await sealTo(identity.encryptionPublicKey, identity.keyId),
      };
    }),
  );
}

/**
 * This reader's wrap of `epoch`: its own identity wrap, or the workspace wrap only while the object
 * is workspace-scoped. A workspace wrap served for another scope is a replayed key every workspace
 * member could open; narrowing gives every historical epoch identity wraps instead.
 */
export function usableWrap({ wraps, policy }: KeyedObject, epoch: number): WrapRowWire | undefined {
  return (
    wraps.find(
      (entry) =>
        entry.chatEpoch === epoch &&
        entry.recipient === "identity" &&
        entry.userId === currentUserId(),
    ) ??
    (policy.scope === "workspace"
      ? wraps.find((entry) => entry.chatEpoch === epoch && entry.recipient === "workspace")
      : undefined)
  );
}

/** Opens a wrap with this account's identity or the workspace key it names. */
export async function openWrap(
  object: Pick<KeyedObject, "kind" | "workspaceId" | "e2eeId">,
  wrap: Omit<WrapRowWire, "id">,
): Promise<Uint8Array> {
  const aad = {
    table: object.kind.wrapTable,
    workspace: object.workspaceId,
    parent: object.e2eeId,
    record: String(wrap.chatEpoch),
    field: wrap.recipientKeyId,
  };
  if (wrap.recipient === "workspace") {
    if (!wrap.workspaceEpoch || !Number.isSafeInteger(wrap.workspaceEpoch)) {
      throw new CryptoError("BAD_ENVELOPE", "Workspace wrap epoch missing");
    }
    const key = await getMemberKey(object.workspaceId, wrap.workspaceEpoch);
    if (key.keyId !== wrap.recipientKeyId)
      throw new CryptoError("DECRYPT_FAILED", "Workspace wrap key mismatch");
    return openBox({ seed: key.seed, box: bytes(wrap.sealed), aad, pad: "none" });
  }
  return keyManager.useAmk(async (_, identity) => {
    if (wrap.userId !== currentUserId() || toBase64Url(identity.keyId) !== wrap.recipientKeyId)
      throw new CryptoError("DECRYPT_FAILED", "Identity wrap mismatch");
    return openBox({ seed: identity.encryption.seed, box: bytes(wrap.sealed), aad, pad: "none" });
  });
}

const opening = new Map<string, Promise<Uint8Array>>();
onSecretsCleared(() => opening.clear());

/**
 * One seed from `seeds`, or opened through `load` once however many callers ask. A lock while it
 * opens discards it instead of refilling the cleared cache.
 */
export async function cachedSeed(
  kind: EpochKind,
  seeds: Map<string, Uint8Array>,
  key: string,
  load: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  if (trust.getSnapshot() === "rollback") {
    throw new CryptoError("DECRYPT_FAILED", "Trust store rollback blocks key access");
  }
  const cached = seeds.get(key);
  if (cached) return cached;
  const openingKey = `${kind.name}:${key}`;
  const pending = opening.get(openingKey);
  if (pending) return pending;
  const open = async () => {
    if (keyManager.getSnapshot().state !== "unlocked") throw new KeysLockedError();
    const generation = secretGeneration();
    const seed = await load();
    if (keyManager.getSnapshot().state !== "unlocked" || secretGeneration() !== generation) {
      seed.fill(0);
      throw new KeysLockedError();
    }
    seeds.set(key, seed);
    return seed;
  };
  const promise = open().finally(() => opening.delete(openingKey));
  opening.set(openingKey, promise);
  return promise;
}

/** Seed of one served epoch. Refuses unsigned epochs and unverifiable signers. */
export async function openEpochSeed(
  object: KeyedObject,
  row: EpochRow | undefined,
): Promise<Uint8Array> {
  const { name } = object.kind;
  if (!row || !row.signature || !row.signerKeyId)
    throw new CryptoError("DECRYPT_FAILED", `${name} key is unsigned`);
  const { creatorId } = object.policy;
  const historical = await object.signer(row.signerKeyId, row.epoch);
  if (!historical) throw new CryptoError("DECRYPT_FAILED", `${name} key signer unavailable`);
  let signer: PublicIdentity | undefined;
  if (historical.status === "retired") {
    // Historical signatures can authenticate reads, never future writes. The seed/public-key
    // equality below still binds the opened wrap to this exact signed epoch.
    if (historical.userId === creatorId) {
      signer = historical;
    } else {
      const workspace = await verifyWorkspaceState(object.workspaceId);
      if (
        historical.userId === workspace.ownerId ||
        workspace.verifiedRoster.members.some((member) => member.userId === historical.userId)
      ) {
        signer = historical;
      }
    }
  } else {
    signer = await activeSigner(object.workspaceId, creatorId, historical);
  }
  if (!signer) throw new CryptoError("DECRYPT_FAILED", `Unknown ${name.toLowerCase()} key signer`);
  const publicKey = bytes(row.publicKey);
  await verifyEpoch(
    object.kind,
    epochFields(object, row, publicKey),
    bytes(row.signature),
    signer.signingPublicKey,
  );
  const wrap = usableWrap(object, row.epoch);
  if (!wrap) throw new CryptoError("DECRYPT_FAILED", `Missing ${name.toLowerCase()} key wrap`);
  const seed = await openWrap(object, wrap);
  if (!equalBytes(await encryptionPublicKeyFromSeed(seed), publicKey)) {
    seed.fill(0);
    throw new CryptoError("DECRYPT_FAILED", `${name} key does not match epoch`);
  }
  return seed;
}

function epochFields(
  { workspaceId, e2eeId }: Pick<KeyedObject, "workspaceId" | "e2eeId">,
  { epoch, keyId, suite }: EpochRow,
  publicKey: Uint8Array,
): EpochFields {
  return { workspaceId, e2eeId, epoch, keyId, suite, publicKey };
}

/**
 * Who may have created the current epoch: for a personal object its creator; for a shared one its
 * creator or a currently picked member; for a workspace one the owner or a roster member.
 */
async function signerAuthorized(
  workspaceId: string,
  userId: string,
  policy: KeyPolicy,
): Promise<boolean> {
  if (policy.scope === "personal") return userId === policy.creatorId;
  if (policy.scope === "shared") {
    return userId === policy.creatorId || policy.members.includes(userId);
  }
  const { verifiedRoster } = await verifyWorkspaceState(workspaceId);
  return (
    userId === verifiedRoster.owner.userId ||
    verifiedRoster.members.some((member) => member.userId === userId)
  );
}

/**
 * Checks a bound current epoch for new encryption against the served policy. "valid": an active,
 * authorized signer bound exactly this object, scope, creator and picked members. "rotate": the
 * epoch may only be replaced (retired signer, signer without current authority, or a proven
 * removal of picked members who left the workspace). Every other mismatch throws: a binding that
 * does not prove the served policy never authorizes encryption, re-certification or widening.
 */
export async function currentBinding(
  object: KeyedObject,
  row: EpochRow,
): Promise<"valid" | "rotate"> {
  const { kind, policy, workspaceId } = object;
  const failed = new CryptoError("DECRYPT_FAILED", `${kind.name} key binding failed`);
  if (!row.bindingSignature || !row.signature || !row.signerKeyId) throw failed;
  if (policy.scope !== "shared" && row.bindingMembers?.length) throw failed;
  const identity = await object.signer(row.signerKeyId, row.epoch);
  if (!identity) throw new CryptoError("DECRYPT_FAILED", `${kind.name} key signer unavailable`);
  // Historical signatures authenticate reads, never future writes.
  if (identity.status === "retired") return "rotate";
  if (
    verifiedBindings.get(`${kind.name}:${epochKey(object.id, row.epoch)}`) ===
    bindingFingerprint(row, policy)
  )
    return "valid";
  const generation = secretGeneration();
  const epoch = epochFields(object, row, bytes(row.publicKey));
  await verifyEpoch(kind, epoch, bytes(row.signature), identity.signingPublicKey);
  // The signature covers the authenticated original members; the served ones are compared after.
  const bound = keyPolicy(policy.scope, policy.creatorId, row.bindingMembers ?? []);
  if (
    !(await verify(
      identity.signingPublicKey,
      kind.binding(epoch, object.id, bound),
      bytes(row.bindingSignature),
    ))
  )
    throw failed;
  if (keyManager.getSnapshot().state !== "unlocked") throw new KeysLockedError();
  const signer = await activeSigner(workspaceId, policy.creatorId, identity);
  if (!signer || !equalBytes(signer.signingPublicKey, identity.signingPublicKey))
    throw new CryptoError("DECRYPT_FAILED", `Unknown ${kind.name.toLowerCase()} key signer`);
  if (!samePolicy(bound, policy)) {
    // A removal batch prunes picked members who left the workspace. Only that narrowing is
    // accepted, and only to start a fresh epoch: nothing added, every missing member absent from
    // the owner-signed roster.
    if (policy.members.some((userId) => !bound.members.includes(userId))) throw failed;
    const { verifiedRoster } = await verifyWorkspaceState(workspaceId);
    const departed = bound.members.filter((userId) => !policy.members.includes(userId));
    if (
      departed.some(
        (userId) =>
          userId === verifiedRoster.owner.userId ||
          verifiedRoster.members.some((member) => member.userId === userId),
      )
    )
      throw failed;
    return "rotate";
  }
  if (!(await signerAuthorized(workspaceId, identity.userId, policy))) return "rotate";
  if (secretGeneration() === generation) rememberBinding(kind, object.id, row, policy);
  return "valid";
}
