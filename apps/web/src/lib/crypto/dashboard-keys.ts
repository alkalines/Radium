import type { ChatScope } from "contracts/chatroom/chat";
import {
  type DashboardContent,
  dashboardHandoverAad,
  MAX_ALWAYS_ALLOWED_DASHBOARDS,
  type OpenedDashboardWire,
  type SealedDashboardWire,
  type ServedDashboard,
} from "contracts/chatroom/dashboards";
import {
  CryptoError,
  DASHBOARD_AAD_TABLES,
  encryptionPublicKeyFromSeed,
  equalBytes,
  generateEncryptionKeyPair,
  openBox,
  sealBox,
  utf8,
} from "radium-crypto";
import type { RouterOutputs } from "@/lib/trpc";
import {
  cachedSeed,
  currentBinding,
  dashboardEpochs,
  epochKey,
  type KeyAudience,
  keyAudience,
  type KeyedObject,
  type KeyPolicy,
  keyPolicy,
  openEpochSeed,
  rememberBinding,
  samePolicy,
  signEpoch,
  wrapSeed,
} from "./epoch-keys";
import { keyManager, KeysLockedError } from "./key-manager";
import { verifyPublicIdentity } from "./public-keys";
import {
  bytes,
  cryptoClient,
  currentUserId,
  newKeyId,
  onSecretsCleared,
  secretGeneration,
  wire,
} from "./runtime";
import { trust } from "./trust-store";

/*
 * Dashboard keys and content on this device. The browser picks a dashboard's ID, so every epoch is
 * signed and bound from the first one on, and a new epoch always reseals the latest revision: the
 * current key alone opens the page. Title and program are separate boxes of one revision.
 */

type KeysState = RouterOutputs["dashboards"]["keys"];
/** Where a dashboard's boxes belong; every served dashboard carries it. */
export type DashboardRef = { id: string; workspace: string; e2eeId: string };
/** The epoch new content of a dashboard is sealed to. */
export type DashboardKey = { epoch: number; publicKey: Uint8Array };

const seeds = new Map<string, Uint8Array>();
onSecretsCleared(() => {
  for (const seed of seeds.values()) seed.fill(0);
  seeds.clear();
});

const servedPolicy = (state: KeysState): KeyPolicy =>
  keyPolicy(state.scope, state.creatorId, state.members);

function keyedDashboard(state: KeysState): KeyedObject {
  return {
    kind: dashboardEpochs,
    id: state.dashboard,
    workspaceId: state.workspace,
    e2eeId: state.e2eeId,
    policy: servedPolicy(state),
    wraps: state.wraps,
    signer: async (keyId) => {
      const signer = state.signers.find((row) => row.keyId === keyId);
      return signer && verifyPublicIdentity(signer);
    },
  };
}

/** Seed of one dashboard epoch, after its signer, signature and public key check out. */
async function openDashboardSeed(dashboard: string, epoch: number): Promise<Uint8Array> {
  return cachedSeed(dashboardEpochs, seeds, epochKey(dashboard, epoch), async () => {
    const state = await cryptoClient().dashboards.keys.query({ dashboard, epoch });
    return openEpochSeed(
      keyedDashboard(state),
      state.epochs.find((row) => row.epoch === epoch),
    );
  });
}

function contentAad(ref: DashboardRef, revision: number, field: "title" | "program") {
  return {
    table: DASHBOARD_AAD_TABLES.revisions,
    workspace: ref.workspace,
    parent: ref.e2eeId,
    record: String(revision),
    field,
  };
}

/** Seals the title and program of `revision` to `key`. */
export async function sealDashboard(
  ref: DashboardRef,
  key: DashboardKey,
  revision: number,
  content: DashboardContent,
): Promise<SealedDashboardWire> {
  const seal = async (field: "title" | "program") =>
    wire(
      await sealBox({
        recipientPublicKey: key.publicKey,
        plaintext: utf8(content[field]),
        aad: contentAad(ref, revision, field),
        pad: field === "title" ? "short" : "content",
      }),
    );
  const [title, program] = await Promise.all([seal("title"), seal("program")]);
  return { epoch: key.epoch, title, program };
}

async function openField(
  ref: DashboardRef,
  revision: number,
  sealed: { epoch: number; box: string },
  field: "title" | "program",
): Promise<string> {
  const plaintext = await openBox({
    seed: await openDashboardSeed(ref.id, sealed.epoch),
    box: bytes(sealed.box),
    aad: contentAad(ref, revision, field),
    pad: field === "title" ? "short" : "content",
  });
  return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
}

/** Opens the title a list row or a dashboard's page serves. */
export function openDashboardTitle(
  ref: DashboardRef,
  revision: number,
  title: { epoch: number; box: string },
): Promise<string> {
  return openField(ref, revision, title, "title");
}

/** Opens one stored revision. */
export async function openDashboardContent(
  ref: DashboardRef,
  { revision, epoch, title, program }: ServedDashboard,
): Promise<DashboardContent> {
  const [openedTitle, openedProgram] = await Promise.all([
    openField(ref, revision, { epoch, box: title }, "title"),
    openField(ref, revision, { epoch, box: program }, "program"),
  ]);
  return { title: openedTitle, program: openedProgram };
}

/** A key pair signed for and bound to one dashboard and audience. Not cached until accepted. */
async function makeEpoch(ref: DashboardRef, epoch: number, policy: KeyPolicy) {
  if (trust.getSnapshot() === "rollback") {
    throw new CryptoError("DECRYPT_FAILED", "Trust store rollback blocks new keys");
  }
  const generation = secretGeneration();
  if (keyManager.getSnapshot().state !== "unlocked") throw new KeysLockedError();
  const { seed, publicKey } = await generateEncryptionKeyPair();
  const fields = { epoch, keyId: newKeyId(), suite: 1 as const };
  const signed = await signEpoch(
    dashboardEpochs,
    { ...fields, workspaceId: ref.workspace, e2eeId: ref.e2eeId, publicKey },
    { id: ref.id, policy },
  );
  const row = { ...fields, publicKey: wire(publicKey), ...signed };
  return {
    row,
    seed,
    publicKey,
    /** Keeps the epoch for this session, once the server stored it. */
    accept: () => {
      if (secretGeneration() !== generation) {
        seed.fill(0);
        return;
      }
      seeds.set(epochKey(ref.id, epoch), seed);
      rememberBinding(dashboardEpochs, ref.id, row, policy);
    },
  };
}

/** Saves a draft as a dashboard of this account's and returns its new ID. */
export async function createDashboard(input: {
  workspace: string;
  chatId: string;
  draftId: string;
  scope: ChatScope;
  members: string[];
  content: DashboardContent;
}): Promise<string> {
  const ref = { id: newKeyId(), workspace: input.workspace, e2eeId: newKeyId() };
  const policy = keyPolicy(input.scope, currentUserId(), input.members);
  const audience = await keyAudience(ref.workspace, policy);
  const epoch = await makeEpoch(ref, 1, policy);
  const saved = await cryptoClient().dashboards.create.mutate({
    workspace: ref.workspace,
    id: ref.id,
    draftId: input.draftId,
    chatId: input.chatId,
    scope: policy.scope,
    ...(policy.scope === "shared" ? { members: policy.members } : {}),
    keys: {
      e2eeId: ref.e2eeId,
      epoch: epoch.row,
      wraps: await wrapEpoch(ref, 1, epoch.seed, audience),
    },
    content: await sealDashboard(ref, { epoch: 1, publicKey: epoch.publicKey }, 1, input.content),
  });
  // Saved before (another Tab, a double click): that dashboard stays, with its own keys.
  if (saved.created) epoch.accept();
  return saved.id;
}

function wrapEpoch(ref: DashboardRef, epoch: number, seed: Uint8Array, audience: KeyAudience) {
  return wrapSeed({
    kind: dashboardEpochs,
    workspaceId: ref.workspace,
    e2eeId: ref.e2eeId,
    epoch,
    seed,
    audience,
  });
}

/** The next epoch for `policy` with the latest revision resealed to it, ready to send. */
async function nextEpoch(state: KeysState, policy: KeyPolicy) {
  const ref = { id: state.dashboard, workspace: state.workspace, e2eeId: state.e2eeId };
  const { content: latest } = await cryptoClient().dashboards.get.query({ dashboard: ref.id });
  if (!latest) throw new CryptoError("BAD_INPUT", "This dashboard is off");
  const content = await openDashboardContent(ref, latest);
  const audience = await keyAudience(ref.workspace, policy);
  const number = state.keyEpoch + 1;
  const epoch = await makeEpoch(ref, number, policy);
  const key = { epoch: number, publicKey: epoch.publicKey };
  return {
    ref,
    audience,
    key,
    accept: epoch.accept,
    rotation: {
      epoch: epoch.row,
      wraps: await wrapEpoch(ref, number, epoch.seed, audience),
      base: latest.revision,
      content: await sealDashboard(ref, key, latest.revision, content),
    },
  };
}

/**
 * The key a manager seals new content to. A new epoch starts first when the current one is stale
 * (someone lost access, or the workspace key rotated), or was signed by an identity that is retired
 * or no longer authorized. A binding that fails throws.
 */
export async function writableDashboardKey(
  dashboard: string,
): Promise<DashboardKey & { ref: DashboardRef }> {
  const state = await cryptoClient().dashboards.keys.query({ dashboard });
  const row = state.epochs.find((entry) => entry.epoch === state.keyEpoch);
  if (!row) throw new CryptoError("BAD_INPUT", "Dashboard has no keys");
  const binding = await currentBinding(keyedDashboard(state), row);
  if (binding === "rotate" || state.rekey || state.staleForWorkspace) {
    const next = await nextEpoch(state, servedPolicy(state));
    await cryptoClient().dashboards.rotate.mutate({ dashboard, ...next.rotation });
    next.accept();
    return { ...next.key, ref: next.ref };
  }
  // The seed may come from the cache, which says nothing about the row served now.
  const publicKey = bytes(row.publicKey);
  const seed = await openDashboardSeed(dashboard, row.epoch);
  if (!equalBytes(await encryptionPublicKeyFromSeed(seed), publicKey)) {
    throw new CryptoError("DECRYPT_FAILED", "Dashboard key does not match epoch");
  }
  return {
    epoch: row.epoch,
    publicKey,
    ref: { id: dashboard, workspace: state.workspace, e2eeId: state.e2eeId },
  };
}

/**
 * Changes who can open a dashboard (its creator only). Starts an epoch bound to the next audience
 * and wraps every earlier one for it too, so added readers can open the whole history.
 */
export async function changeDashboardAudience(input: {
  dashboard: string;
  scope: ChatScope;
  members: string[];
}): Promise<void> {
  const { dashboard } = input;
  const state = await cryptoClient().dashboards.keys.query({ dashboard });
  const policy = keyPolicy(input.scope, state.creatorId, input.members);
  if (samePolicy(policy, servedPolicy(state))) return;
  const { ref, audience, rotation, accept } = await nextEpoch(state, policy);
  for (let epoch = 1; epoch <= state.keyEpoch; epoch++) {
    const seed = await openDashboardSeed(dashboard, epoch);
    rotation.wraps.push(...(await wrapEpoch(ref, epoch, seed, audience)));
  }
  await cryptoClient().dashboards.setAudience.mutate({
    dashboard,
    scope: policy.scope,
    ...(policy.scope === "shared" ? { members: policy.members } : {}),
    keys: rotation,
  });
  accept();
}

/** Saves a renamed or restored revision on top of the latest one. */
export async function reviseDashboard(
  dashboard: string,
  action: "rename" | "restore",
  change: (latest: DashboardContent) => DashboardContent,
): Promise<void> {
  // First: it may reseal the latest revision to a new epoch.
  const key = await writableDashboardKey(dashboard);
  const { content: latest } = await cryptoClient().dashboards.get.query({ dashboard });
  if (!latest) throw new CryptoError("BAD_INPUT", "This dashboard is off");
  const content = change(await openDashboardContent(key.ref, latest));
  await cryptoClient().dashboards.revise.mutate({
    dashboard,
    action,
    base: latest.revision,
    content: await sealDashboard(key.ref, key, latest.revision + 1, content),
  });
}

/** A saved dashboard decrypted for one turn, with the key the turn may seal an edit to. */
export async function openDashboardForTurn(dashboard: string): Promise<OpenedDashboardWire> {
  const key = await writableDashboardKey(dashboard);
  const { content: latest } = await cryptoClient().dashboards.get.query({ dashboard });
  if (!latest) throw new CryptoError("BAD_INPUT", "This dashboard is off");
  return {
    id: dashboard,
    revision: latest.revision,
    ...(await openDashboardContent(key.ref, latest)),
    recipientKey: {
      e2eeId: key.ref.e2eeId,
      epoch: key.epoch,
      publicKey: wire(key.publicKey),
    },
  };
}

/**
 * The dashboards a turn may use, opened for its request: those always allowed in the chat and
 * `allowed`, the ones allowed for the reply that continues. One this device cannot open is left
 * out, and the model is told so if it asks for it.
 */
export async function openTurnDashboards(
  chatId: string,
  allowed: readonly string[],
): Promise<OpenedDashboardWire[]> {
  const always = await cryptoClient()
    .dashboards.alwaysAllowed.query({ chatId })
    .catch(() => []);
  const ids = [...new Set([...always, ...allowed])].slice(0, 2 * MAX_ALWAYS_ALLOWED_DASHBOARDS);
  const opened = await Promise.all(
    ids.map((dashboard) => openDashboardForTurn(dashboard).catch(() => undefined)),
  );
  return opened.filter((dashboard) => dashboard !== undefined);
}

/** Seals an opened dashboard for one waiting Code Mode call, so Valkey only relays a box. */
export async function sealDashboardHandover(
  opened: OpenedDashboardWire,
  prompt: { workspace: string; chatId: string; publicKey: string },
): Promise<string> {
  return wire(
    await sealBox({
      recipientPublicKey: bytes(prompt.publicKey),
      plaintext: utf8(JSON.stringify(opened)),
      aad: dashboardHandoverAad({ ...prompt, dashboard: opened.id }),
      pad: "content",
    }),
  );
}
