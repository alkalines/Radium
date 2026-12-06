import {
  CAPSULE_BYTES,
  ENCRYPTION_PUBLIC_KEY_BYTES,
  fromBase64Url,
  SIGNATURE_BYTES,
  SUITE_1,
  type AadParts,
} from "radium-crypto";
import { z } from "zod";

import { bytesField, encodedLength, keyIdSchema } from "./account";

/*
 * Wire format of workspace key records (docs/deprecated/E2EE/Keys.md "Workspaces"). Byte values travel as
 * unpadded base64url; inputs decode to bytes at the procedure boundary, outputs stay text. Every
 * private key is a box sealed to a public key the server cannot open: the server checks shapes,
 * signatures and authority, never content.
 */

/**
 * AAD of a historical (legacy-v1) sealed box: binds the box to its origin table, record and
 * workspace. This dedicated domain prevents historical payloads from becoming valid live
 * commands. Shared by the server custody release and the client's legacy conversion.
 */
export function legacyAad(table: string, record: string, workspace?: string): AadParts {
  return { workspace: workspace ?? "", parent: "legacy-v1", table, record, field: "legacy" };
}

/** Largest box the server stores for invites, phrases and roster bodies. */
export const MAX_KEY_BOX_BYTES = 65_536;
/** Largest trust store envelope. */
export const MAX_TRUST_STORE_BYTES = 262_144;
/** A sealed 32-byte seed is one capsule plus a short envelope; anything larger is junk. */
export const MAX_SEALED_KEY_BYTES = CAPSULE_BYTES + 256;
/** Grants one call may store: owner and member for up to 200 members and the owner. */
export const MAX_GRANTS_PER_CALL = 402;
/** Identities one directory read may ask for. */
export const MAX_IDENTITY_LOOKUPS = 200;
/** Most epochs `workspaceArchivedEpochs` returns per call. */
export const ARCHIVED_EPOCH_PAGE = 64;
/** How long an invite link stays usable. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Base64url of 1..`maxBytes` bytes, parsed to bytes. */
export function boxField(maxBytes: number) {
  return z
    .string()
    .min(2)
    .max(encodedLength(maxBytes))
    .transform((text, ctx) => {
      let bytes: Uint8Array;
      try {
        bytes = fromBase64Url(text);
      } catch {
        ctx.addIssue({ code: "custom", message: "expected base64url" });
        return z.NEVER;
      }
      if (bytes.length < 1 || bytes.length > maxBytes) {
        ctx.addIssue({ code: "custom", message: `expected at most ${maxBytes} bytes` });
        return z.NEVER;
      }
      return bytes;
    });
}

/** A positive safe integer: epochs and versions. */
export const positiveIntSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Better Auth user ids (imported) and UUIDv7 strings. */
export const userIdSchema = z.string().min(1).max(64);

export const WORKSPACE_KEY_PURPOSES = ["member", "owner"] as const;
export const workspaceKeyPurposeSchema = z.enum(WORKSPACE_KEY_PURPOSES);

/** A workspace key seed sealed to one active identity, signed by the granter's identity. */
export const grantInputSchema = z.strictObject({
  epoch: positiveIntSchema,
  purpose: workspaceKeyPurposeSchema,
  userId: userIdSchema,
  recipientKeyId: keyIdSchema,
  granterKeyId: keyIdSchema,
  sealed: boxField(MAX_SEALED_KEY_BYTES),
  signature: bytesField(SIGNATURE_BYTES),
});

/** Public halves of one workspace key epoch; private seeds exist only in grants. */
export const epochInputSchema = z.strictObject({
  epoch: positiveIntSchema,
  suite: z.literal(SUITE_1),
  memberKeyId: keyIdSchema,
  memberPublicKey: bytesField(ENCRYPTION_PUBLIC_KEY_BYTES),
  ownerKeyId: keyIdSchema,
  ownerPublicKey: bytesField(ENCRYPTION_PUBLIC_KEY_BYTES),
});

/** Owner-signed roster bytes (`signRoster`). */
export const rosterInputSchema = z.strictObject({
  version: positiveIntSchema,
  body: boxField(MAX_KEY_BOX_BYTES),
  signature: bytesField(SIGNATURE_BYTES),
  signerKeyId: keyIdSchema,
});

/**
 * A new epoch with the owner's grants and the roster that lists it, stored atomically. Not strict
 * at the top level: procedures merge it with their `workspace` input.
 */
export const workspaceKeysInputSchema = z.object({
  epoch: epochInputSchema,
  grants: z.array(grantInputSchema).max(MAX_GRANTS_PER_CALL),
  roster: rosterInputSchema,
});

export type GrantInput = z.output<typeof grantInputSchema>;
export type EpochInput = z.output<typeof epochInputSchema>;
export type RosterInput = z.output<typeof rosterInputSchema>;
export type WorkspaceKeysInput = z.output<typeof workspaceKeysInputSchema>;
export type WorkspaceKeysInputWire = z.input<typeof workspaceKeysInputSchema>;

/** A public identity (`identityKeys`); byte values base64url. */
export const publicIdentitySchema = z.object({
  userId: z.string(),
  keyId: z.string(),
  suite: z.number(),
  encryptionPublicKey: z.string(),
  signingPublicKey: z.string(),
  selfSignature: z.string(),
});

/** A public identity looked up by key id; retired keys still verify old signatures. */
export const historicalIdentitySchema = publicIdentitySchema.extend({
  status: z.enum(["active", "retired"]),
});

export const workspaceEpochSchema = z.object({
  epoch: z.number(),
  suite: z.number(),
  memberKeyId: z.string(),
  memberPublicKey: z.string(),
  ownerKeyId: z.string(),
  ownerPublicKey: z.string(),
  createdBy: z.string(),
  createdAt: z.number(),
  /** Roster archive chain value `A_epoch` once a roster archived this epoch (`workspaceArchivedEpochs`). */
  rosterArchiveHash: z.string().nullable(),
});

export const workspaceGrantSchema = z.object({
  epoch: z.number(),
  purpose: workspaceKeyPurposeSchema,
  userId: z.string(),
  recipientKeyId: z.string(),
  granterUserId: z.string(),
  granterKeyId: z.string(),
  sealed: z.string(),
  signature: z.string(),
  createdAt: z.number(),
});

export const signedRosterSchema = z.object({
  version: z.number(),
  body: z.string(),
  signature: z.string(),
  signerKeyId: z.string(),
});

export const JOIN_REQUEST_SOURCES = ["invite", "phrase", "request"] as const;
export const joinRequestSourceSchema = z.enum(JOIN_REQUEST_SOURCES);

export const joinRequestSchema = z.object({
  id: z.string(),
  userId: z.string(),
  keyId: z.string(),
  source: joinRequestSourceSchema,
  mac: z.string().nullable(),
  ownerSecret: z.string().nullable(),
  /** `inviteId` or `phraseId` the proof came from; the AAD record of `ownerSecret`. */
  sourceId: z.string().nullable(),
  epoch: z.number().nullable(),
  createdAt: z.number(),
});

/**
 * Key state of one workspace for an owner or member. `epochs` is the roster window (the newest
 * `ROSTER_EPOCH_WINDOW` epochs, ascending); `myGrants` and `grantedEpoch` cover only those epochs.
 * Join proofs are visible to the owner, and members' key requests to listed members (re-grants).
 */
export const workspaceKeyStateSchema = z.object({
  role: z.enum(["owner", "member"]),
  ownerId: z.string(),
  keyEpoch: z.number().nullable(),
  epochs: z.array(workspaceEpochSchema),
  roster: signedRosterSchema.nullable(),
  myGrants: z.array(workspaceGrantSchema),
  members: z.array(
    z.object({
      userId: z.string(),
      role: z.enum(["owner", "member"]),
      keyId: z.string().nullable(),
      /** Newest window epoch an owner-signed member grant covers for the member's active identity. */
      grantedEpoch: z.number().nullable(),
    }),
  ),
  joinRequests: z.array(joinRequestSchema),
  phrase: z.object({ epoch: z.number(), phraseId: z.string(), wrapper: z.string() }).nullable(),
  invites: z.array(
    z.object({ inviteId: z.string(), invitedUserId: z.string(), expiresAt: z.number() }),
  ),
});

/** One page of archived epochs with the caller's grants and the claimed chain prefix. */
export const workspaceArchivedEpochsSchema = z.object({
  prefixHash: z.string().nullable(),
  epochs: z.array(workspaceEpochSchema),
  myGrants: z.array(workspaceGrantSchema),
});

export type WorkspaceKeyState = z.infer<typeof workspaceKeyStateSchema>;
export type WorkspaceEpochRow = z.infer<typeof workspaceEpochSchema>;
export type WorkspaceGrantRow = z.infer<typeof workspaceGrantSchema>;
