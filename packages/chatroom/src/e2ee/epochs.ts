import type { ChatScope } from "contracts/chatroom/chat";
import { type ChatKeyInput, MAX_CHAT_WRAPS, type WrapInput } from "contracts/e2ee/chat-keys";
import { and, eq, or, sql } from "drizzle-orm";
import {
  chatKeyBindingStatement,
  chatKeyStatement,
  dashboardKeyBindingStatement,
  dashboardKeyStatement,
  ENCRYPTION_PUBLIC_KEY_BYTES,
  verify,
} from "radium-crypto";

import { e2eeIdentities, e2eeWorkspaceEpochs, e2eeWorkspaceGrants } from "platform/db/schema/e2ee";
import { workspaceMembers } from "platform/db/schema/workspaces";
import {
  activeIdentities,
  activeIdentity,
  invalidKeys,
  type LockedWorkspace,
  workspaceUsers,
} from "platform/e2ee/policy";
import type { Database } from "platform/ports/types";

/*
 * The key rules chats and dashboards share: which signatures make an epoch trustworthy, whom its
 * wraps may target, and what an audience change must carry. The caller owns the rows, takes the
 * locks and authorizes the user. Chats and dashboards differ only in the statements they sign
 * ({@link KeyStatements}), so a key made for one can never be presented as the other's.
 */

/** The chat or dashboard an epoch belongs to. */
export type KeyedObject = { id: string; workspaceId: string; e2eeId: string };

/**
 * The raw audience a `bindingSignature` covers: scope, creator and the declared picked members
 * (not filtered by current workspace membership). Members only matter for `shared`.
 */
export type KeyAudience = { scope: ChatScope; creatorId: string; members: string[] };

type PublicEpoch = { epoch: number; keyId: string; suite: number; publicKey: Uint8Array };

/** The bytes one kind of object signs for its epochs. */
export type KeyStatements = {
  key: (object: Omit<KeyedObject, "id">, epoch: PublicEpoch) => Uint8Array;
  binding: (object: KeyedObject, epoch: PublicEpoch, audience: KeyAudience) => Uint8Array;
};

export const chatStatements: KeyStatements = {
  key: ({ workspaceId, e2eeId }, { epoch, keyId, suite, publicKey }) =>
    chatKeyStatement({ workspaceId, chatE2eeId: e2eeId, epoch, keyId, suite, publicKey }),
  binding: ({ id, workspaceId, e2eeId }, { epoch, keyId, suite, publicKey }, audience) =>
    chatKeyBindingStatement({
      chatId: id,
      workspaceId,
      chatE2eeId: e2eeId,
      epoch,
      keyId,
      suite,
      publicKey,
      ...audience,
    }),
};

export const dashboardStatements: KeyStatements = {
  key: ({ workspaceId, e2eeId }, { epoch, keyId, suite, publicKey }) =>
    dashboardKeyStatement({ workspaceId, dashboardE2eeId: e2eeId, epoch, keyId, suite, publicKey }),
  binding: ({ id, workspaceId, e2eeId }, { epoch, keyId, suite, publicKey }, audience) =>
    dashboardKeyBindingStatement({
      dashboardId: id,
      workspaceId,
      dashboardE2eeId: e2eeId,
      epoch,
      keyId,
      suite,
      publicKey,
      ...audience,
    }),
};

/** Whether `supplied` is exactly the canonical member list a binding for `audience` signed. */
function bindingMembersMatch(audience: KeyAudience, supplied: string[] | null | undefined) {
  if (audience.scope !== "shared") return !supplied || supplied.length === 0;
  const expected = [...new Set(audience.members)].sort();
  return (
    !!supplied &&
    supplied.length === expected.length &&
    supplied.every((member, index) => member === expected[index])
  );
}

/** A stored epoch row of either kind. */
export type StoredEpoch = PublicEpoch & {
  signerUserId: string | null;
  signerKeyId: string | null;
  signature: Uint8Array | null;
  bindingSignature: Uint8Array | null;
  bindingMembers: string[] | null;
};

/**
 * Whether a stored epoch may receive new content: suite 1, an original signature by the recorded
 * signer's ACTIVE identity, a signer who can still read the object (`canRead`), and a binding over
 * the object's id and its CURRENT `audience` whose stored member list matches. Anything else is
 * read-only history that a rotation must replace.
 */
export async function epochIsBound(
  db: Database,
  statements: KeyStatements,
  object: KeyedObject,
  audience: KeyAudience,
  key: StoredEpoch,
  canRead: (userId: string) => Promise<boolean>,
): Promise<boolean> {
  if (
    key.suite !== 1 ||
    key.publicKey.byteLength !== ENCRYPTION_PUBLIC_KEY_BYTES ||
    !key.signature ||
    !key.signerKeyId ||
    !key.signerUserId ||
    !key.bindingSignature
  ) {
    return false;
  }
  const [signer] = await db
    .select()
    .from(e2eeIdentities)
    .where(eq(e2eeIdentities.keyId, key.signerKeyId));
  if (!signer || signer.userId !== key.signerUserId || signer.status !== "active") return false;
  return (
    (await verify(signer.signingPublicKey, statements.key(object, key), key.signature)) &&
    (await canRead(key.signerUserId)) &&
    bindingMembersMatch(audience, key.bindingMembers) &&
    (await verify(
      signer.signingPublicKey,
      statements.binding(object, key, audience),
      key.bindingSignature,
    ))
  );
}

/**
 * Whether some current workspace user's active identity holds an owner-granted member key of the
 * current epoch. A no-recovery reset retires identities without rotating workspace keys, so the
 * existence of the epoch alone does not mean anyone can open what is sealed to it.
 */
export async function workspaceMemberKeyAvailable(
  db: Database,
  workspace: LockedWorkspace,
): Promise<boolean> {
  if (workspace.keyEpoch === null) return false;
  const [row] = await db
    .select({ one: sql`1` })
    .from(e2eeWorkspaceGrants)
    .innerJoin(
      e2eeIdentities,
      and(
        eq(e2eeIdentities.userId, e2eeWorkspaceGrants.userId),
        eq(e2eeIdentities.status, "active"),
        eq(e2eeIdentities.keyId, e2eeWorkspaceGrants.recipientKeyId),
      ),
    )
    .where(
      and(
        eq(e2eeWorkspaceGrants.workspaceId, workspace.id),
        eq(e2eeWorkspaceGrants.epoch, workspace.keyEpoch),
        eq(e2eeWorkspaceGrants.purpose, "member"),
        eq(e2eeWorkspaceGrants.granterUserId, workspace.ownerId),
        or(
          eq(e2eeWorkspaceGrants.userId, workspace.ownerId),
          sql`exists (select 1 from ${workspaceMembers} where ${workspaceMembers.workspaceId} = ${workspace.id} and ${workspaceMembers.userId} = ${e2eeWorkspaceGrants.userId})`,
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Validates a public epoch and its signatures against the signer `userId`'s active identity. A
 * `bindingSignature` must verify over `binding.audience` (the audience the epoch serves: the NEXT
 * scope and members when it comes with a scope change); `binding.required` demands one.
 */
export async function validateEpoch(
  db: Database,
  statements: KeyStatements,
  object: KeyedObject,
  epoch: ChatKeyInput,
  userId: string,
  binding: { audience: KeyAudience; required: boolean },
): Promise<void> {
  if (
    !!epoch.signerKeyId !== !!epoch.signature ||
    (epoch.bindingSignature && !epoch.signature) ||
    (epoch.bindingMembers && !epoch.bindingSignature) ||
    (binding.required && !epoch.bindingSignature)
  ) {
    invalidKeys();
  }
  if (!epoch.signerKeyId || !epoch.signature) return;
  const signer = await activeIdentity(db, userId);
  if (
    !signer ||
    signer.keyId !== epoch.signerKeyId ||
    !(await verify(signer.signingPublicKey, statements.key(object, epoch), epoch.signature))
  ) {
    invalidKeys();
  }
  if (
    epoch.bindingSignature &&
    !(
      bindingMembersMatch(binding.audience, epoch.bindingMembers) &&
      (await verify(
        signer.signingPublicKey,
        statements.binding(object, epoch, binding.audience),
        epoch.bindingSignature,
      ))
    )
  ) {
    invalidKeys();
  }
}

/**
 * Validates wrap recipients against the audience: workspace wraps only for `workspace` scope,
 * sealed to the current workspace epoch's member key; identity wraps only to active identities of
 * current workspace users who are in the audience (creator and picked members still in the
 * workspace; anyone in the workspace for `workspace`). With `coverage`, every epoch in `epochs`
 * must reach the whole audience. A wrap's `chatEpoch` is the object's epoch, for dashboards too.
 */
export async function validateWraps(
  db: Database,
  audience: KeyAudience,
  workspace: LockedWorkspace,
  wraps: WrapInput[],
  epochs: number[],
  coverage = true,
): Promise<void> {
  if (wraps.length > MAX_CHAT_WRAPS) invalidKeys();
  const users = await workspaceUsers(db, workspace);
  const recipients = new Set(
    [audience.creatorId, ...audience.members].filter((id) => users.has(id)),
  );
  const identities = await activeIdentities(
    db,
    wraps.flatMap((wrap) => (wrap.recipient === "identity" ? [wrap.userId] : [])),
  );
  let memberKeyId: string | undefined;
  if (workspace.keyEpoch !== null && wraps.some((wrap) => wrap.recipient === "workspace")) {
    const [row] = await db
      .select({ memberKeyId: e2eeWorkspaceEpochs.memberKeyId })
      .from(e2eeWorkspaceEpochs)
      .where(
        and(
          eq(e2eeWorkspaceEpochs.workspaceId, workspace.id),
          eq(e2eeWorkspaceEpochs.epoch, workspace.keyEpoch),
        ),
      );
    memberKeyId = row?.memberKeyId;
  }

  for (const wrap of wraps) {
    if (!epochs.includes(wrap.chatEpoch)) invalidKeys();
    if (wrap.recipient === "workspace") {
      if (
        audience.scope !== "workspace" ||
        wrap.workspaceEpoch !== workspace.keyEpoch ||
        memberKeyId === undefined ||
        wrap.recipientKeyId !== memberKeyId
      ) {
        invalidKeys();
      }
    } else if (
      (audience.scope !== "workspace" && !recipients.has(wrap.userId)) ||
      !users.has(wrap.userId) ||
      identities.get(wrap.userId)?.keyId !== wrap.recipientKeyId
    ) {
      invalidKeys();
    }
  }
  if (!coverage) return;
  for (const epoch of epochs) {
    const covered =
      audience.scope === "workspace"
        ? wraps.some(
            (wrap) =>
              wrap.chatEpoch === epoch &&
              wrap.recipient === "workspace" &&
              wrap.workspaceEpoch === workspace.keyEpoch,
          )
        : [...recipients].every((userId) =>
            wraps.some(
              (wrap) =>
                wrap.chatEpoch === epoch && wrap.recipient === "identity" && wrap.userId === userId,
            ),
          );
    if (!covered) invalidKeys();
  }
}

/** Keys that come with an audience change: the next epoch and the wraps it and history need. */
export type AudienceChangeKeys = { rotate?: ChatKeyInput; wraps: WrapInput[] };

/**
 * Validates the keys of an audience change by `userId`. Every actual change starts a fresh epoch
 * signed and bound to the NEXT audience and covering it; widening also rewraps every earlier epoch
 * to the added readers, so they get the complete history. Without keys only an unchanged audience
 * passes.
 */
export async function validateAudienceChange(
  db: Database,
  statements: KeyStatements,
  object: KeyedObject,
  workspace: LockedWorkspace,
  userId: string,
  input: {
    keyEpoch: number;
    previous: KeyAudience;
    next: KeyAudience;
    keys?: AudienceChangeKeys;
  },
): Promise<void> {
  const { previous, next, keys } = input;
  const added =
    next.scope === "shared"
      ? next.members.filter(
          (id) =>
            previous.scope === "personal" ||
            (previous.scope === "shared" && !previous.members.includes(id)),
        )
      : [];
  const changed =
    next.scope !== previous.scope ||
    (next.scope === "shared" &&
      (previous.members.length !== next.members.length ||
        previous.members.some((id) => !next.members.includes(id))));
  if (changed && !keys?.rotate) invalidKeys();
  if (!keys) return;

  const epochs = Array.from({ length: input.keyEpoch }, (_, index) => index + 1);
  const { rotate, wraps } = keys;
  if (rotate) {
    if (rotate.epoch !== input.keyEpoch + 1 || !rotate.signature) invalidKeys();
    await validateEpoch(db, statements, object, rotate, userId, { audience: next, required: true });
  }
  await validateWraps(
    db,
    next,
    workspace,
    wraps,
    rotate ? [...epochs, rotate.epoch] : epochs,
    false,
  );
  if (rotate) {
    const current = wraps.filter((wrap) => wrap.chatEpoch === rotate.epoch);
    await validateWraps(db, next, workspace, current, [rotate.epoch]);
  }
  if (next.scope === "workspace" && previous.scope !== "workspace") {
    const history = wraps.filter((wrap) => epochs.includes(wrap.chatEpoch));
    await validateWraps(db, next, workspace, history, epochs);
  }
  for (const epoch of epochs) {
    for (const member of added) {
      const wrapped = wraps.some(
        (wrap) =>
          wrap.chatEpoch === epoch && wrap.recipient === "identity" && wrap.userId === member,
      );
      if (!wrapped) invalidKeys();
    }
  }
}
