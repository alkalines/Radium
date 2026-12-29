import type { ChatScope } from "contracts/chatroom/chat";
import {
  CryptoError,
  encryptionPublicKeyFromSeed,
  equalBytes,
  generateEncryptionKeyPair,
  toBase64Url,
} from "radium-crypto";
import type { RouterInputs, RouterOutputs } from "@/lib/trpc";
import {
  cachedSeed,
  chatEpochs,
  currentBinding,
  epochKey,
  type EpochRow,
  type KeyAudience,
  keyAudience,
  type KeyedObject,
  type KeyPolicy,
  keyPolicy,
  openEpochSeed,
  openWrap,
  rememberBinding,
  samePolicy,
  signEpoch,
  usableWrap,
  type WrapRowWire,
  wrapSeed,
} from "./epoch-keys";
import { keyManager, KeysLockedError } from "./key-manager";
import {
  bytes,
  wire,
  cryptoClient,
  currentUserId,
  newKeyId,
  onSecretsCleared,
  secretGeneration,
} from "./runtime";
import { fetchHistoricalIdentities } from "./public-keys";
import { trust } from "./trust-store";

/** Wire shape of a new chat's keys (`chats.create`). */
export type ChatKeysSetupWire = RouterInputs["chats"]["create"]["keys"];
type EpochWire = ChatKeysSetupWire["epoch"];
type ChatKeysState = RouterOutputs["e2ee"]["chatKeys"];
const servedPolicy = (state: ChatKeysState): KeyPolicy =>
  keyPolicy(state.scope, state.creatorId, state.members);

/** A chat's served key state, as the shared epoch rules read it. */
function keyedChat(chatId: string, state: ChatKeysState): KeyedObject {
  if (!state.e2eeId) throw new CryptoError("BAD_INPUT", "Chat has no keys");
  return {
    kind: chatEpochs,
    id: chatId,
    workspaceId: state.workspace,
    e2eeId: state.e2eeId,
    policy: servedPolicy(state),
    wraps: state.wraps,
    signer: async (keyId, epoch) =>
      (await fetchHistoricalIdentities([keyId], { chatId, epoch })).get(keyId),
  };
}

/** A stored original policy, or undefined for malformed entries and those stored before bindings. */
function storedPolicy(value: unknown): KeyPolicy | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { scope, creatorId, members } = value as Record<string, unknown>;
  if (
    (scope !== "personal" && scope !== "shared" && scope !== "workspace") ||
    typeof creatorId !== "string" ||
    !Array.isArray(members) ||
    !members.every((member) => typeof member === "string")
  )
    return undefined;
  return keyPolicy(scope, creatorId, members);
}
const seeds = new Map<string, Uint8Array>();
/** Original policy of each epoch this device generated, keyed by e2eeId and, once known, chat ID. */
const devicePolicies = new Map<string, KeyPolicy>();
type UnsignedEpoch = {
  chatId: string;
  workspaceId: string;
  e2eeId: string;
  epoch: number;
  keyId: string;
  suite: number;
  publicKey: string;
  /** Original policy the epoch was created for; entries stored before bindings lack it. */
  policy?: KeyPolicy;
};
const unsigned = new Map<string, Omit<UnsignedEpoch, "chatId">>();
onSecretsCleared(() => {
  for (const seed of seeds.values()) seed.fill(0);
  seeds.clear();
  devicePolicies.clear();
  unsigned.clear();
});
const unsignedStore = (userId: string) => `radium.e2ee.unsigned.v1:${userId}`;

/** Drops a locally made epoch the server never accepted, so it is neither reused nor signed. */
function forgetDeviceEpoch(e2eeId: string, epoch: number): void {
  const key = epochKey(e2eeId, epoch);
  seeds.get(key)?.fill(0);
  seeds.delete(key);
  devicePolicies.delete(key);
  unsigned.delete(key);
}

/**
 * Generates epoch `epoch` for `policy`, remembering the policy for this device. It is signed while
 * unlocked; with the server-assigned `chatId` it is also bound to that chat and policy, which
 * requires unlocked keys. Only a new chat's first epoch is ever created unsigned (locked device).
 */
async function makeEpoch(input: {
  workspaceId: string;
  e2eeId: string;
  epoch: number;
  policy: KeyPolicy;
  chatId?: string;
}) {
  const { workspaceId, e2eeId, epoch, policy, chatId } = input;
  if (trust.getSnapshot() === "rollback") {
    throw new CryptoError("DECRYPT_FAILED", "Trust store rollback blocks new keys");
  }
  const generation = secretGeneration();
  if (chatId && keyManager.getSnapshot().state !== "unlocked") throw new KeysLockedError();
  const pair = await generateEncryptionKeyPair();
  const epochWire: EpochWire = {
    epoch,
    keyId: newKeyId(),
    suite: 1,
    publicKey: wire(pair.publicKey),
  };
  if (keyManager.getSnapshot().state === "unlocked") {
    Object.assign(
      epochWire,
      await signEpoch(
        chatEpochs,
        { workspaceId, e2eeId, ...epochWire, publicKey: pair.publicKey },
        chatId ? { id: chatId, policy } : undefined,
      ),
    );
  }
  if (secretGeneration() !== generation || (chatId && !epochWire.bindingSignature)) {
    pair.seed.fill(0);
    throw new KeysLockedError();
  }
  seeds.set(epochKey(e2eeId, epoch), pair.seed);
  devicePolicies.set(epochKey(e2eeId, epoch), policy);
  if (!epochWire.signature) {
    unsigned.set(epochKey(e2eeId, epoch), {
      workspaceId,
      e2eeId,
      epoch,
      keyId: epochWire.keyId,
      suite: epochWire.suite,
      publicKey: toBase64Url(pair.publicKey),
      policy,
    });
  }
  return { wire: epochWire, ...pair };
}

async function newChatKeys(
  workspaceId: string,
  audience: KeyAudience,
  policy: KeyPolicy,
  chatId?: string,
) {
  const e2eeId = newKeyId();
  const pair = await makeEpoch({ workspaceId, e2eeId, epoch: 1, policy, chatId });
  const wraps = await wrapSeed({
    kind: chatEpochs,
    workspaceId,
    e2eeId,
    epoch: 1,
    seed: pair.seed,
    audience,
  });
  return {
    keys: { e2eeId, epoch: pair.wire, wraps } satisfies ChatKeysSetupWire,
    e2eeId,
    epoch: 1 as const,
    publicKey: pair.publicKey,
    seed: pair.seed,
  };
}

/**
 * Creates a new chat's first key and audience wraps before the server assigns its ID; locked
 * devices use only previously verified public keys. The epoch carries no binding, so this device
 * remembers its original policy: the creator may continue it while locked, or bind it when signing
 * it after unlock, only while the server still serves that exact policy.
 */
export async function createChatKeys(input: {
  workspaceId: string;
  scope: ChatScope;
  members?: string[];
}): Promise<{
  keys: ChatKeysSetupWire;
  e2eeId: string;
  epoch: 1;
  publicKey: Uint8Array;
  seed: Uint8Array;
}> {
  // The creator is this user, so the audience needs no workspace lookup (locked creation works).
  const audience: KeyAudience =
    input.scope === "workspace"
      ? { scope: "workspace" }
      : {
          scope: input.scope,
          recipients: [
            ...new Set([
              currentUserId(),
              ...(input.scope === "shared" ? (input.members ?? []) : []),
            ]),
          ],
          withoutKeys: [],
        };
  return newChatKeys(
    input.workspaceId,
    audience,
    keyPolicy(input.scope, currentUserId(), input.members),
  );
}

/** Binds a just-created in-memory seed to the server-assigned chat ID. */
export function rememberChatSeed(
  chatId: string,
  e2eeId: string,
  epoch: number,
  seed: Uint8Array,
): void {
  if (!seeds.has(epochKey(e2eeId, epoch))) {
    seed.fill(0);
    throw new KeysLockedError();
  }
  seeds.set(epochKey(chatId, epoch), seed);
  seeds.set(epochKey(e2eeId, epoch), seed);
  const policy = devicePolicies.get(epochKey(e2eeId, epoch));
  if (policy) devicePolicies.set(epochKey(chatId, epoch), policy);
  const status = keyManager.getSnapshot();
  const pending = unsigned.get(epochKey(e2eeId, epoch));
  if (pending && status.state === "locked") {
    try {
      const name = unsignedStore(status.userId);
      const entries = JSON.parse(localStorage.getItem(name) ?? "[]") as UnsignedEpoch[];
      const remaining = entries.filter(
        (entry) => !(entry.chatId === chatId && entry.epoch === epoch),
      );
      localStorage.setItem(name, JSON.stringify([...remaining, { ...pending, chatId }]));
    } catch {
      /* Public statement only; missing cache means rotate rather than trust unsigned data. */
    }
  }
}

/** Seed of one chat epoch. Refuses unsigned foreign epochs and unverifiable signers. */
export async function openChatSeed(chatId: string, epoch: number): Promise<Uint8Array> {
  return cachedSeed(chatEpochs, seeds, epochKey(chatId, epoch), async () => {
    // Exactly this epoch: the default `chatKeys` answer lists only the newest epochs.
    const state = await cryptoClient().e2ee.chatKeys.query({ chatId, epoch });
    return openEpochSeed(
      keyedChat(chatId, state),
      state.epochs.find((entry) => entry.epoch === epoch),
    );
  });
}

/** Opens a Home row through the complete signed-epoch verification path. */
export async function openRowSeed(input: {
  chatId: string;
  workspaceId: string;
  e2eeId: string;
  wrap: WrapRowWire;
}): Promise<Uint8Array> {
  return openChatSeed(input.chatId, input.wrap.chatEpoch);
}

/**
 * Starts epoch `epoch` of a keyed chat, bound to the chat and the served `policy`, and keeps its
 * seed for this device.
 */
async function rotateChatEpoch(input: {
  chatId: string;
  workspaceId: string;
  e2eeId: string;
  epoch: number;
  policy: KeyPolicy;
}) {
  if (keyManager.getSnapshot().state !== "unlocked") throw new KeysLockedError();
  const audience = await keyAudience(input.workspaceId, input.policy);
  const next = await makeEpoch(input);
  try {
    const wraps = await wrapSeed({
      kind: chatEpochs,
      workspaceId: input.workspaceId,
      e2eeId: input.e2eeId,
      epoch: input.epoch,
      seed: next.seed,
      audience,
    });
    await cryptoClient().e2ee.rotateChatKey.mutate({
      chatId: input.chatId,
      epoch: next.wire,
      wraps,
    });
  } catch (error) {
    forgetDeviceEpoch(input.e2eeId, input.epoch);
    throw error;
  }
  rememberChatSeed(input.chatId, input.e2eeId, input.epoch, next.seed);
  rememberBinding(chatEpochs, input.chatId, next.wire, input.policy);
  return {
    e2eeId: input.e2eeId,
    workspaceId: input.workspaceId,
    epoch: input.epoch,
    keyId: next.wire.keyId,
    publicKey: next.publicKey,
    scope: input.policy.scope,
    creatorId: input.policy.creatorId,
  };
}

type KeyPlan = { kind: "use" } | { kind: "sign"; expected: UnsignedEpoch } | { kind: "rotate" };

/**
 * How new content may be encrypted to a chat's current epoch. A bound epoch is used only while
 * fresh and after `currentBinding`. An unbound one (made before its chat ID existed, or by an
 * earlier version) is never certified from server data: only this device's own epoch, while the
 * server still serves its remembered original policy, is continued while locked or, still unsigned
 * after unlock, signed and bound. Everything else needs a fresh bound epoch.
 */
async function planCurrentKey(
  chatId: string,
  state: ChatKeysState,
  row: EpochRow,
): Promise<KeyPlan> {
  const object = keyedChat(chatId, state);
  // A workspace chat whose current epoch predates the workspace's current key epoch was readable
  // with a removed member's key; the owner's rewrap does not change that, so start a new epoch.
  const stale = state.rekey || (state.scope === "workspace" && state.staleForWorkspace);
  if (row.bindingSignature) {
    const binding = await currentBinding(object, row);
    return binding === "valid" && !stale ? { kind: "use" } : { kind: "rotate" };
  }
  const key = epochKey(chatId, row.epoch);
  const own = devicePolicies.get(key);
  if (stale || !own || !samePolicy(own, object.policy) || !seeds.has(key))
    return { kind: "rotate" };
  if (keyManager.getSnapshot().state !== "unlocked") return { kind: "use" };
  const pending = row.signature ? undefined : unsigned.get(epochKey(object.e2eeId, row.epoch));
  return pending ? { kind: "sign", expected: { ...pending, chatId } } : { kind: "rotate" };
}

function requireOwnUnsignedChat(state: ChatKeysState, expected: UnsignedEpoch): void {
  if (
    state.creatorId !== currentUserId() ||
    state.e2eeId !== expected.e2eeId ||
    state.workspace !== expected.workspaceId
  )
    throw new CryptoError("DECRYPT_FAILED", "Unsigned chat identity changed");
}

/**
 * Signs this device's own unsigned epoch, never a substituted one: the served public key must be
 * the remembered one and match the opened seed. The v1 signature keeps its history readable; the
 * binding is added only for the current epoch while the server serves exactly the remembered
 * original policy. "unavailable": no seed can be opened yet.
 */
async function signOwnEpoch(
  state: ChatKeysState,
  row: EpochRow,
  expected: UnsignedEpoch,
): Promise<"bound" | "signed" | "unavailable"> {
  requireOwnUnsignedChat(state, expected);
  const publicKey = bytes(row.publicKey);
  // Public encryption keys let the backend seal arbitrary seeds. Remembering the exact
  // locally-created statement prevents signing an attacker-known substituted epoch.
  if (
    row.keyId !== expected.keyId ||
    row.suite !== expected.suite ||
    toBase64Url(publicKey) !== expected.publicKey
  )
    throw new CryptoError("DECRYPT_FAILED", "Unsigned chat public key changed");
  const object = keyedChat(expected.chatId, state);
  const cached = seeds.get(epochKey(expected.chatId, row.epoch));
  const wrap = cached ? undefined : usableWrap(object, row.epoch);
  if (!cached && !wrap) return "unavailable";
  const seed = cached ?? (await openWrap(object, wrap!));
  try {
    if (!equalBytes(await encryptionPublicKeyFromSeed(seed), publicKey))
      throw new CryptoError("DECRYPT_FAILED", "Unsigned chat key mismatch");
    const policy =
      row.epoch === state.keyEpoch && expected.policy && samePolicy(expected.policy, object.policy)
        ? expected.policy
        : undefined;
    const signed = await signEpoch(
      chatEpochs,
      {
        workspaceId: state.workspace,
        e2eeId: expected.e2eeId,
        epoch: row.epoch,
        keyId: row.keyId,
        suite: row.suite,
        publicKey,
      },
      policy ? { id: expected.chatId, policy } : undefined,
    );
    await cryptoClient().e2ee.signChatKey.mutate({
      chatId: expected.chatId,
      epoch: row.epoch,
      ...signed,
    });
    unsigned.delete(epochKey(expected.e2eeId, row.epoch));
    if (!policy) return "signed";
    rememberBinding(chatEpochs, expected.chatId, { ...row, ...signed }, policy);
    return "bound";
  } finally {
    if (!cached) seed.fill(0);
  }
}

/**
 * Produces the public key new content is encrypted to, starting a fresh bound epoch whenever the
 * current one is stale, unbound (other than this device's own new chat), signed by a retired or
 * unauthorized identity, or bound to members proven to have left. A binding that fails throws.
 * `scope` and `creatorId` are the audience that epoch's binding proves.
 */
export async function writableChatKey(chatId: string): Promise<{
  e2eeId: string;
  workspaceId: string;
  epoch: number;
  keyId: string;
  publicKey: Uint8Array;
  scope: ChatScope;
  creatorId: string;
}> {
  const state = await cryptoClient().e2ee.chatKeys.query({ chatId });
  if (!state.e2eeId || !state.keyEpoch) throw new CryptoError("BAD_INPUT", "Chat has no keys");
  const row = state.epochs.find((entry) => entry.epoch === state.keyEpoch);
  if (!row) {
    // No key row for the current epoch: a keyless legacy chat (e.g. imported from Convex with
    // custody-sealed history). Create its first bound epoch; the server releases custody into
    // native sealed fields under it in the same call.
    return rotateChatEpoch({
      chatId,
      workspaceId: state.workspace,
      e2eeId: state.e2eeId,
      epoch: state.keyEpoch + 1,
      policy: servedPolicy(state),
    });
  }
  const plan = await planCurrentKey(chatId, state, row);
  if (
    plan.kind === "rotate" ||
    (plan.kind === "sign" && (await signOwnEpoch(state, row, plan.expected)) !== "bound")
  ) {
    return rotateChatEpoch({
      chatId,
      workspaceId: state.workspace,
      e2eeId: state.e2eeId,
      epoch: state.keyEpoch + 1,
      policy: servedPolicy(state),
    });
  }
  // Authenticate the exact queried public key even for a locally created/cached epoch. A second
  // query inside openChatSeed may return different metadata; a cache hit alone authenticates no row.
  const seed = await openChatSeed(chatId, state.keyEpoch);
  if (!equalBytes(await encryptionPublicKeyFromSeed(seed), bytes(row.publicKey))) {
    throw new CryptoError("DECRYPT_FAILED", "Chat key does not match epoch");
  }
  return {
    e2eeId: state.e2eeId,
    workspaceId: state.workspace,
    epoch: state.keyEpoch,
    keyId: row.keyId,
    publicKey: bytes(row.publicKey),
    scope: state.scope,
    creatorId: state.creatorId,
  };
}

/**
 * Changes audience. Every actual change of scope or picked members starts a fresh epoch bound to
 * the next policy, so no earlier binding ever certifies a new audience; every historical epoch is
 * also wrapped for the new audience, so added readers get the complete history.
 */
export async function changeChatScope(input: {
  chatId: string;
  scope: ChatScope;
  members?: string[];
  /** An ACP chat's next binding, signed for exactly the new audience (`signAcpBinding`). */
  acpBinding?: RouterInputs["chats"]["setScope"]["acpBinding"];
}): Promise<void> {
  const state = await cryptoClient().e2ee.chatKeys.query({ chatId: input.chatId });
  if (state.creatorId !== currentUserId())
    throw new CryptoError("BAD_INPUT", "Only the creator changes scope");
  // The server keeps a shared chat's picked members when none are supplied.
  const members =
    input.scope === "shared"
      ? (input.members ?? (state.scope === "shared" ? state.members : []))
      : [];
  const next = keyPolicy(input.scope, state.creatorId, members);
  if (!state.e2eeId || !state.keyEpoch || samePolicy(next, servedPolicy(state))) {
    await cryptoClient().chats.setScope.mutate(input);
    return;
  }
  const audience = await keyAudience(state.workspace, next);
  const epoch = state.keyEpoch + 1;
  const fresh = await makeEpoch({
    workspaceId: state.workspace,
    e2eeId: state.e2eeId,
    epoch,
    policy: next,
    chatId: input.chatId,
  });
  try {
    const wraps = await wrapSeed({
      kind: chatEpochs,
      workspaceId: state.workspace,
      e2eeId: state.e2eeId,
      epoch,
      seed: fresh.seed,
      audience,
    });
    // Epochs are contiguous from 1; each is fetched and verified on its own (`openChatSeed`), as
    // `chatKeys` lists only the newest ones.
    for (let historical = 1; historical <= state.keyEpoch; historical++)
      wraps.push(
        ...(await wrapSeed({
          kind: chatEpochs,
          workspaceId: state.workspace,
          e2eeId: state.e2eeId,
          epoch: historical,
          seed: await openChatSeed(input.chatId, historical),
          audience,
        })),
      );
    await cryptoClient().chats.setScope.mutate({
      ...input,
      keys: { rotate: fresh.wire, wraps },
    });
  } catch (error) {
    forgetDeviceEpoch(state.e2eeId, epoch);
    throw error;
  }
  rememberChatSeed(input.chatId, state.e2eeId, epoch, fresh.seed);
  rememberBinding(chatEpochs, input.chatId, fresh.wire, next);
}

/**
 * Signs this device's persisted unsigned chat epochs after unlock, never foreign or substituted
 * ones. Entries stored before bindings, and epochs that are no longer current or whose served
 * policy differs from the remembered one, get only the v1 signature for their history; new
 * content then starts a fresh bound epoch.
 */
export async function signUnsignedChatKeys(): Promise<void> {
  const userId = currentUserId();
  let entries: UnsignedEpoch[];
  try {
    entries = JSON.parse(localStorage.getItem(unsignedStore(userId)) ?? "[]");
  } catch {
    return;
  }
  const remaining: UnsignedEpoch[] = [];
  for (const entry of entries) {
    const expected = { ...entry, policy: storedPolicy(entry.policy) };
    const state = await cryptoClient().e2ee.chatKeys.query({
      chatId: expected.chatId,
      epoch: expected.epoch,
    });
    requireOwnUnsignedChat(state, expected);
    const row = state.epochs.find((epoch) => epoch.epoch === expected.epoch);
    if (!row || row.signature) continue;
    if ((await signOwnEpoch(state, row, expected)) === "unavailable") remaining.push(entry);
  }
  try {
    localStorage.setItem(unsignedStore(userId), JSON.stringify(remaining));
  } catch {
    /* No secret material. */
  }
}
