import { IDENTITY_STATUSES } from "contracts/e2ee/account";
import { sql } from "drizzle-orm";
import {
  bytea,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";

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
