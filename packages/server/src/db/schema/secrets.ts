/**
 * Secret Store tables, owned by `src/secrets/`. Columns mirror the `convex-secret-store` 0.2.0
 * component rows so the importer copies them verbatim: the envelope fields stay the component's
 * unpadded base64url strings (not `bytea`), because their AAD and wrapped DEKs must survive
 * byte-for-byte (invariant 2).
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import type { SecretEventType, SecretMetadata } from "../../secrets/namespaces";

/**
 * One encrypted value per `(namespace, name)`. The value is AES-256-GCM encrypted under a per-secret
 * DEK; the DEK is wrapped under the `SECRET_STORE_KEYS` KEK `key_version`. Nothing here is plaintext
 * except `namespace`, `name` and `metadata` (masked previews only).
 */
export const secrets = pgTable(
  "secrets",
  {
    id: text("id").primaryKey(),
    namespace: text("namespace").notNull(),
    name: text("name").notNull(),
    encryptedValue: text("encrypted_value").notNull(),
    iv: text("iv").notNull(),
    wrappedDek: text("wrapped_dek").notNull(),
    dekIv: text("dek_iv").notNull(),
    keyVersion: integer("key_version").notNull(),
    metadata: jsonb("metadata").$type<SecretMetadata>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    uniqueIndex("secrets_namespace_name_key").on(table.namespace, table.name),
    // Rotation scans rows below the active KEK version.
    index("secrets_key_version_idx").on(table.keyVersion),
  ],
);

/**
 * Append-only audit trail of Secret Store writes. No foreign key to `secrets`: a `deleted` event
 * outlives its secret, exactly like the component's `secretEvents`. `metadata` is operation
 * context (`{ reason }`, `{ fromVersion, toVersion }`), never the secret's own metadata.
 */
export const secretEvents = pgTable(
  "secret_events",
  {
    id: text("id").primaryKey(),
    secretId: text("secret_id").notNull(),
    namespace: text("namespace").notNull(),
    name: text("name").notNull(),
    type: text("type").$type<SecretEventType>().notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "secret_events_type_check",
      sql`${table.type} in ('created', 'updated', 'deleted', 'rotated')`,
    ),
  ],
);
