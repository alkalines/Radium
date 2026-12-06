import { IDENTITY_STATUSES } from "contracts/e2ee/account";
import { JOIN_REQUEST_SOURCES, WORKSPACE_KEY_PURPOSES } from "contracts/e2ee/keys";
import { sql } from "drizzle-orm";
import {
  bytea,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";
import { workspaces } from "./workspaces";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow();

/*
 * Account key records behind the OPAQUE payload hooks (`src/e2ee/records.ts`, audit I2). Byte
 * values are `bytea`; timestamps are `timestamptz` (`mode: "date"`). Imported rows keep their
 * Convex `_id` (invariant 1). Both tables cascade with the user: nothing here outlives the account.
 */

/**
 * An account identity: public keys, the private keys sealed under the AMK (`secrets`) and the AMK
 * wrapped under the recovery key. Never deleted while the user exists; replaced identities are
 * `retired` so a later recovery key or device can still open personal data sealed to them.
 */
export const e2eeIdentities = pgTable(
  "e2ee_identities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Unpadded base64url of the 16-byte key id (also the envelope keyRef). */
    keyId: text("key_id").notNull(),
    suite: integer("suite").notNull(),
    encryptionPublicKey: bytea("encryption_public_key").notNull(),
    signingPublicKey: bytea("signing_public_key").notNull(),
    secrets: bytea("secrets").notNull(),
    selfSignature: bytea("self_signature").notNull(),
    recoveryWrapper: bytea("recovery_wrapper").notNull(),
    status: text("status", { enum: IDENTITY_STATUSES }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    uniqueIndex("e2ee_identities_key_id_key").on(table.keyId),
    index("e2ee_identities_user_id_status_idx").on(table.userId, table.status),
    // At most one active identity per user; activation retires the previous one first.
    uniqueIndex("e2ee_identities_one_active_per_user")
      .on(table.userId)
      .where(sql`${table.status} = 'active'`),
    check("e2ee_identities_status_check", sql`${table.status} in ('pending', 'active', 'retired')`),
  ],
);

/**
 * The AMK wrapped under one OPAQUE credential version's export key, pointing at the identity that
 * credential unlocks. One row per `(user, credential version)`.
 */
export const e2eeKeyBundles = pgTable(
  "e2ee_key_bundles",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialVersion: text("credential_version").notNull(),
    identityId: text("identity_id")
      .notNull()
      .references(() => e2eeIdentities.id, { onDelete: "cascade" }),
    passwordWrapper: bytea("password_wrapper").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("e2ee_key_bundles_user_id_credential_version_key").on(
      table.userId,
      table.credentialVersion,
    ),
    index("e2ee_key_bundles_identity_id_idx").on(table.identityId),
  ],
);

export type E2eeIdentityRow = typeof e2eeIdentities.$inferSelect;
export type E2eeKeyBundleRow = typeof e2eeKeyBundles.$inferSelect;

/**
 * One per user: trust pins (fingerprints the user approved), an envelope under a key derived from
 * the AMK. `version` only grows; `saveTrustStore` is a compare-and-set on it so a stale device
 * cannot overwrite newer decisions.
 */
export const e2eeTrustStores = pgTable("e2ee_trust_stores", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  envelope: bytea("envelope").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
});

/*
 * Workspace key records (`src/e2ee/workspace-keys.ts`, docs/deprecated/E2EE/Keys.md "Workspaces"). Everything
 * cascades with its workspace. Users referenced by grants, invites and join requests cascade too:
 * their identities (the keys those rows are bound to) are gone with the account.
 */

/** Public halves of one workspace key epoch (member key and owner key). */
export const e2eeWorkspaceEpochs = pgTable(
  "e2ee_workspace_epochs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    epoch: integer("epoch").notNull(),
    suite: integer("suite").notNull(),
    memberKeyId: text("member_key_id").notNull(),
    memberPublicKey: bytea("member_public_key").notNull(),
    ownerKeyId: text("owner_key_id").notNull(),
    ownerPublicKey: bytea("owner_public_key").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    /**
     * Roster archive chain value `A_epoch` copied from the newest stored roster whose
     * `archive.through` is this epoch: the claimed prefix readers verify newer archived epochs
     * from. `null` while the epoch is in the roster window.
     */
    rosterArchiveHash: text("roster_archive_hash"),
  },
  (table) => [
    uniqueIndex("e2ee_workspace_epochs_workspace_id_epoch_key").on(table.workspaceId, table.epoch),
  ],
);

/** A workspace private key of one epoch sealed to one identity, signed by the granter's identity. */
export const e2eeWorkspaceGrants = pgTable(
  "e2ee_workspace_grants",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    epoch: integer("epoch").notNull(),
    purpose: text("purpose", { enum: WORKSPACE_KEY_PURPOSES }).notNull(),
    /** The recipient. */
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    recipientKeyId: text("recipient_key_id").notNull(),
    granterUserId: text("granter_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    granterKeyId: text("granter_key_id").notNull(),
    sealed: bytea("sealed").notNull(),
    signature: bytea("signature").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: "e2ee_workspace_grants_epoch_fk",
      columns: [table.workspaceId, table.epoch],
      foreignColumns: [e2eeWorkspaceEpochs.workspaceId, e2eeWorkspaceEpochs.epoch],
    }).onDelete("cascade"),
    // One grant per recipient, epoch and purpose; a better one replaces it (`storeGrant`).
    uniqueIndex("e2ee_workspace_grants_recipient_key").on(
      table.workspaceId,
      table.userId,
      table.epoch,
      table.purpose,
    ),
    index("e2ee_workspace_grants_workspace_id_epoch_idx").on(table.workspaceId, table.epoch),
    check("e2ee_workspace_grants_purpose_check", sql`${table.purpose} in ('member', 'owner')`),
  ],
);

/** Owner-signed roster versions; the highest version is current. */
export const e2eeRosters = pgTable(
  "e2ee_rosters",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    body: bytea("body").notNull(),
    signature: bytea("signature").notNull(),
    signerKeyId: text("signer_key_id").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("e2ee_rosters_workspace_id_version_key").on(table.workspaceId, table.version),
  ],
);

/**
 * A single-use access link payload for one existing member; the link secret stays in the URL
 * fragment. Expired rows are pruned by the `e2ee:prune` task and ignored before that.
 */
export const e2eeInvites = pgTable(
  "e2ee_invites",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    inviteId: text("invite_id").notNull(),
    invitedUserId: text("invited_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    epoch: integer("epoch").notNull(),
    sealed: bytea("sealed").notNull(),
    /** The link secret sealed to the workspace owner key, for checking the join proof later. */
    ownerSecret: bytea("owner_secret").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    uniqueIndex("e2ee_invites_invite_id_key").on(table.inviteId),
    // One open invite per invited member; a new one replaces it.
    uniqueIndex("e2ee_invites_workspace_id_invited_user_id_key").on(
      table.workspaceId,
      table.invitedUserId,
    ),
    index("e2ee_invites_expires_at_idx").on(table.expiresAt),
  ],
);

/** The member key of one epoch wrapped under the optional workspace key phrase. */
export const e2eePhrases = pgTable(
  "e2ee_phrases",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    epoch: integer("epoch").notNull(),
    phraseId: text("phrase_id").notNull(),
    wrapper: bytea("wrapper").notNull(),
    /** The phrase entropy sealed to the workspace owner key, for checking join proofs. */
    ownerSecret: bytea("owner_secret").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("e2ee_phrases_workspace_id_epoch_key").on(table.workspaceId, table.epoch),
  ],
);

/**
 * A member's pending key request or join proof, resolved by the owner (or a listed member, for
 * re-grants). At most one per member identity.
 */
export const e2eeJoinRequests = pgTable(
  "e2ee_join_requests",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    keyId: text("key_id").notNull(),
    source: text("source", { enum: JOIN_REQUEST_SOURCES }).notNull(),
    mac: bytea("mac"),
    ownerSecret: bytea("owner_secret"),
    /** `inviteId` or `phraseId` the proof came from; the AAD record of `owner_secret`. */
    sourceId: text("source_id"),
    epoch: integer("epoch"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("e2ee_join_requests_identity_key").on(table.workspaceId, table.userId, table.keyId),
    check(
      "e2ee_join_requests_source_check",
      sql`${table.source} in ('invite', 'phrase', 'request')`,
    ),
  ],
);

/**
 * One historical row's sealed plaintext, held under the deployment custody key until a native
 * recipient key exists to release it into the row's native sealed fields (import-convex-export
 * custody flow). `tableName`/`recordId` name the Convex-shaped origin row (AAD-bound the same
 * way); `chatId` denormalizes chat rows for release lookups and carries no FK because the
 * sidecar spans tables. The box is always inline (storage-backed Convex envelopes are inlined
 * at import), so no separate storage index exists. Deleted on release; a failed release leaves
 * the row untouched.
 */
export const e2eeLegacyCustody = pgTable(
  "e2ee_legacy_custody",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    chatId: text("chat_id"),
    userId: text("user_id"),
    tableName: text("table_name").notNull(),
    recordId: text("record_id").notNull(),
    kind: text("kind").notNull().default("custody"),
    keyId: text("key_id").notNull(),
    epoch: integer("epoch").notNull(),
    box: bytea("box").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("e2ee_legacy_custody_record_key").on(table.tableName, table.recordId),
    index("e2ee_legacy_custody_chat_id_idx").on(table.chatId),
    index("e2ee_legacy_custody_workspace_id_idx").on(table.workspaceId),
  ],
);

export type E2eeLegacyCustodyRow = typeof e2eeLegacyCustody.$inferSelect;
export type E2eeWorkspaceEpochRow = typeof e2eeWorkspaceEpochs.$inferSelect;
export type E2eeWorkspaceGrantRow = typeof e2eeWorkspaceGrants.$inferSelect;
export type E2eeRosterRow = typeof e2eeRosters.$inferSelect;
export type E2eeJoinRequestRow = typeof e2eeJoinRequests.$inferSelect;
