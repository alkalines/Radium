import {
  type IdentityRecord,
  type IdentityRecordWire,
  MAX_CREDENTIAL_VERSION_LENGTH,
  type NewKeysPayload,
  parseRegistrationPayload,
  type RegistrationFlow,
  type RegistrationPayload,
  type ResetPayloadWire,
  type SignInPayloadWire,
} from "contracts/e2ee/account";
import { and, eq, ne } from "drizzle-orm";
import { equalBytes, toBase64Url } from "radium-crypto";

import { newId } from "../db/id";
import { user } from "../db/schema/auth";
import {
  e2eeIdentities,
  e2eeKeyBundles,
  type E2eeIdentityRow,
  type E2eeKeyBundleRow,
} from "../db/schema/e2ee";
import type { Database } from "../ports/types";

/*
 * Account key records behind the OPAQUE payload hooks (audit I2). One `e2ee_key_bundles` row per
 * `(user, credential version)` holds that credential's password wrapper and points at an
 * `e2ee_identities` row. Rows are written before the plugin switches the account to the new
 * version and cleaned up only afterwards, so whatever version the account points at always has
 * its bundle. Only the auth hooks call these, with a userId the plugin already authenticated
 * (session, OPAQUE proof or reset token).
 *
 * Every write runs in one transaction that first locks the user row: commits and activations of
 * one user are serialized (Convex got this from OCC), while other users are unaffected. The lock
 * is `FOR NO KEY UPDATE`, which still lets foreign-key checks on the user proceed.
 */

/** Bytes as Drizzle's `bytea` column type (Node `Buffer`), without copying. */
function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function lockUser(tx: Database, userId: string) {
  const locked = await tx
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, userId))
    .for("no key update");
  if (locked.length === 0) throw new Error("User not found");
}

async function findBundle(tx: Database, userId: string, credentialVersion: string) {
  const [bundle] = await tx
    .select()
    .from(e2eeKeyBundles)
    .where(
      and(
        eq(e2eeKeyBundles.userId, userId),
        eq(e2eeKeyBundles.credentialVersion, credentialVersion),
      ),
    );
  return bundle ?? null;
}

async function findIdentity(tx: Database, identityId: string) {
  const [identity] = await tx
    .select()
    .from(e2eeIdentities)
    .where(eq(e2eeIdentities.id, identityId));
  return identity ?? null;
}

function identityMatches(
  identity: E2eeIdentityRow,
  record: IdentityRecord,
  recoveryWrapper: Uint8Array,
) {
  return (
    identity.keyId === record.keyId &&
    identity.suite === record.suite &&
    equalBytes(identity.encryptionPublicKey, record.encryptionPublicKey) &&
    equalBytes(identity.signingPublicKey, record.signingPublicKey) &&
    equalBytes(identity.secrets, record.secrets) &&
    equalBytes(identity.selfSignature, record.selfSignature) &&
    equalBytes(identity.recoveryWrapper, recoveryWrapper)
  );
}

/** Whether an already stored bundle is exactly what `payload` would commit (a retried commit). */
async function isSameCommit(tx: Database, bundle: E2eeKeyBundleRow, payload: RegistrationPayload) {
  const identity = await findIdentity(tx, bundle.identityId);
  if (!identity || !equalBytes(bundle.passwordWrapper, payload.passwordWrapper)) return false;

  if (payload.kind === "rewrap") return identity.keyId === payload.keyId;
  return identityMatches(identity, payload.identity, payload.recoveryWrapper);
}

/**
 * Inserts the identity of a `new-keys` payload as `pending`. A key id that already exists is
 * reused only for a byte-identical pending identity of the same user (a retry); anything else is
 * a collision or an attempt to adopt someone else's or a replaced identity and fails.
 */
async function insertPendingIdentity(tx: Database, userId: string, payload: NewKeysPayload) {
  const [existing] = await tx
    .select()
    .from(e2eeIdentities)
    .where(eq(e2eeIdentities.keyId, payload.identity.keyId));
  if (existing) {
    const isRetry =
      existing.userId === userId &&
      existing.status === "pending" &&
      identityMatches(existing, payload.identity, payload.recoveryWrapper);
    if (!isRetry) throw new Error("Key id already in use");
    return existing.id;
  }

  const id = newId();
  const { identity } = payload;
  await tx.insert(e2eeIdentities).values({
    id,
    userId,
    keyId: identity.keyId,
    suite: identity.suite,
    encryptionPublicKey: toBuffer(identity.encryptionPublicKey),
    signingPublicKey: toBuffer(identity.signingPublicKey),
    secrets: toBuffer(identity.secrets),
    selfSignature: toBuffer(identity.selfSignature),
    recoveryWrapper: toBuffer(payload.recoveryWrapper),
    status: "pending",
  });
  return id;
}

/**
 * The identity a `rewrap` payload keeps: the one referenced by the bundle of the credential the
 * account points at right now. The client proved the current password (or recovered the AMK), so
 * any other key id is a client bug or a forged payload.
 */
async function currentIdentityForRewrap(
  tx: Database,
  userId: string,
  currentCredentialVersion: string | null,
  keyId: string,
) {
  if (currentCredentialVersion === null) throw new Error("Account has no keys to keep");

  const current = await findBundle(tx, userId, currentCredentialVersion);
  const identity = current ? await findIdentity(tx, current.identityId) : null;
  if (
    !identity ||
    identity.userId !== userId ||
    identity.keyId !== keyId ||
    identity.status === "retired"
  ) {
    throw new Error("Key id is not the account's current identity");
  }
  return identity.id;
}

export interface CommitBundleInput {
  userId: string;
  credentialVersion: string;
  /** The version the account points at while this runs (`null` on sign-up and attach). */
  currentCredentialVersion: string | null;
  flow: RegistrationFlow;
  payload: unknown;
}

/**
 * `commitPayload`: stores the bundle of a credential version that is not active yet. Idempotent
 * per `(userId, credentialVersion)`: repeating the same commit is a no-op, a different payload
 * for an already committed version fails. The payload is parsed again here so the stored rows
 * never depend on the caller having run `validatePayload`. A `rewrap` must keep the identity of
 * `currentCredentialVersion`.
 */
export async function commitBundle(db: Database, input: CommitBundleInput): Promise<void> {
  const versionLength = input.credentialVersion.length;
  if (versionLength === 0 || versionLength > MAX_CREDENTIAL_VERSION_LENGTH) {
    throw new Error("Invalid credential version");
  }
  const payload = parseRegistrationPayload(input.payload, input.flow);

  await db.transaction(async (tx) => {
    await lockUser(tx, input.userId);

    const existing = await findBundle(tx, input.userId, input.credentialVersion);
    if (existing) {
      if (await isSameCommit(tx, existing, payload)) return;
      throw new Error("A different key bundle is already committed for this credential");
    }

    let identityId: string;
    if (payload.kind === "new-keys") {
      identityId = await insertPendingIdentity(tx, input.userId, payload);
    } else {
      identityId = await currentIdentityForRewrap(
        tx,
        input.userId,
        input.currentCredentialVersion,
        payload.keyId,
      );
    }

    await tx.insert(e2eeKeyBundles).values({
      id: newId(),
      userId: input.userId,
      credentialVersion: input.credentialVersion,
      identityId,
      passwordWrapper: toBuffer(payload.passwordWrapper),
    });
  });
}

export interface ActivateBundleInput {
  userId: string;
  credentialVersion: string;
  previousCredentialVersion: string | null;
}

/**
 * `activatePayload`, and the repair path of `loadPayload` (with `previousCredentialVersion:
 * null`). Runs after the account switched to `credentialVersion`.
 *
 * - Deletes only the bundle of `previousCredentialVersion`: its wrapper opens the AMK with the
 *   replaced password. Other versions may belong to flows still in progress.
 * - Retires (never deletes) the previous identity when the new credential carries a different one.
 * - Makes the new identity the user's only active one, unless it was already retired. That
 *   happens only when this activation is stale: a later switch replaced this version's identity
 *   and settled first. Pending identities of other versions are left alone: they may belong to a
 *   concurrent flow that committed but has not switched yet, and its own activation settles them.
 *
 * Safe to repeat. When the new bundle is gone, a later activation already deleted it as its own
 * previous version and settled the identities; only the previous bundle is deleted then.
 */
export async function activateBundle(db: Database, input: ActivateBundleInput): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUser(tx, input.userId);

    const bundle = await findBundle(tx, input.userId, input.credentialVersion);
    const identity = bundle ? await findIdentity(tx, bundle.identityId) : null;
    const now = new Date();

    if (input.previousCredentialVersion !== null) {
      const previous = await findBundle(tx, input.userId, input.previousCredentialVersion);
      if (previous) {
        await tx.delete(e2eeKeyBundles).where(eq(e2eeKeyBundles.id, previous.id));
        const previousIdentity = await findIdentity(tx, previous.identityId);
        const replaced =
          identity !== null &&
          previousIdentity !== null &&
          previousIdentity.id !== identity.id &&
          previousIdentity.status !== "retired";
        if (replaced) {
          await tx
            .update(e2eeIdentities)
            .set({ status: "retired", retiredAt: now })
            .where(eq(e2eeIdentities.id, previousIdentity.id));
        }
      }
    }

    if (!identity || identity.status === "retired") return;

    // Retire first: the partial unique index allows one active identity per user at any moment.
    await tx
      .update(e2eeIdentities)
      .set({ status: "retired", retiredAt: now })
      .where(
        and(
          eq(e2eeIdentities.userId, input.userId),
          eq(e2eeIdentities.status, "active"),
          ne(e2eeIdentities.id, identity.id),
        ),
      );
    if (identity.status !== "active") {
      await tx
        .update(e2eeIdentities)
        .set({ status: "active" })
        .where(eq(e2eeIdentities.id, identity.id));
    }
  });
}

export interface LoadedBundle {
  passwordWrapper: Uint8Array;
  identity: E2eeIdentityRow;
}

/** Stored bundle and identity of exactly one credential version, for `loadPayload`. */
export async function loadBundle(
  db: Database,
  userId: string,
  credentialVersion: string,
): Promise<LoadedBundle | null> {
  const [row] = await db
    .select({ passwordWrapper: e2eeKeyBundles.passwordWrapper, identity: e2eeIdentities })
    .from(e2eeKeyBundles)
    .innerJoin(e2eeIdentities, eq(e2eeIdentities.id, e2eeKeyBundles.identityId))
    .where(
      and(
        eq(e2eeKeyBundles.userId, userId),
        eq(e2eeKeyBundles.credentialVersion, credentialVersion),
        eq(e2eeIdentities.userId, userId),
      ),
    );
  return row ?? null;
}

/** Wire form of a stored identity; never includes the recovery wrapper. */
function identityToWire(identity: E2eeIdentityRow): IdentityRecordWire {
  return {
    keyId: identity.keyId,
    suite: identity.suite,
    encryptionPublicKey: toBase64Url(identity.encryptionPublicKey),
    signingPublicKey: toBase64Url(identity.signingPublicKey),
    secrets: toBase64Url(identity.secrets),
    selfSignature: toBase64Url(identity.selfSignature),
  };
}

/** `loadPayload` result for sign-in, or `null` when the credential has no bundle. */
export function signInPayload(loaded: LoadedBundle | null): SignInPayloadWire | null {
  if (!loaded) return null;
  return {
    v: 1,
    passwordWrapper: toBase64Url(loaded.passwordWrapper),
    identity: identityToWire(loaded.identity),
  };
}

/**
 * `loadPayload` result for reset verify: the current identity with its recovery wrapper. Only
 * ciphertext and public keys; a reset token holder still needs the recovery key or another
 * unlocked device to open it (audit I3).
 */
export function resetPayload(loaded: { identity: E2eeIdentityRow } | null): ResetPayloadWire {
  if (!loaded) return { v: 1, identity: null };
  return {
    v: 1,
    recoveryWrapper: toBase64Url(loaded.identity.recoveryWrapper),
    identity: identityToWire(loaded.identity),
  };
}
