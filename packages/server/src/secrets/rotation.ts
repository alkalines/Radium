import { and, asc, gt, lt, ne, sql } from "drizzle-orm";

import { newId } from "../db/id";
import { secretEvents, secrets } from "../db/schema/secrets";
import type { Database } from "../ports/types";
import { rewrapSecretDek } from "./envelope";
import type { SecretKeyring } from "./keys";

/** A secret rotation could not re-wrap; an operator must re-add its KEK or delete the row. */
export type SkippedSecret = {
  id: string;
  namespace: string;
  name: string;
  keyVersion: number;
  reason: "key_unavailable" | "decryption_failed";
};

export type RotationResult = { activeVersion: number; rotated: number; skipped: SkippedSecret[] };

/**
 * Re-wraps every DEK below the keyring's active KEK version under the active KEK. Values and their
 * IVs are untouched, so this is cheap and safe to re-run (a crashed run resumes; rows already on the
 * active version are not selected). Each batch is one transaction: the rows are locked, re-wrapped
 * in memory, then written with one `UPDATE … FROM (VALUES …)` and one multi-row event insert.
 *
 * Rows whose version is not configured, or whose wrapped DEK no longer authenticates (KEK material
 * replaced under the same version), are skipped and reported instead of failing the run. Retire an
 * old key only after {@link isRotationComplete} returns `true`.
 */
export async function rotateSecretKeys(
  db: Database,
  keyring: SecretKeyring,
  { batchSize = 100 }: { batchSize?: number } = {},
): Promise<RotationResult> {
  const activeVersion = keyring.activeVersion;
  const skipped: SkippedSecret[] = [];
  let rotated = 0;
  // Keyset cursor over ids, so skipped rows (still below the active version) are not re-read forever.
  let after = "";

  for (;;) {
    const batch = await db.transaction(async (tx) => {
      // FOR UPDATE serializes with concurrent puts and rotation runs; Postgres re-checks the version
      // condition after the lock, so a row another writer just moved to the active version drops out.
      const rows = await tx
        .select()
        .from(secrets)
        .where(and(lt(secrets.keyVersion, activeVersion), gt(secrets.id, after)))
        .orderBy(asc(secrets.id))
        .limit(batchSize)
        .for("update");

      const updates: {
        id: string;
        wrappedDek: string;
        dekIv: string;
        from: (typeof rows)[number];
      }[] = [];
      for (const row of rows) {
        let reason: SkippedSecret["reason"] = "key_unavailable";
        if (keyring.has(row.keyVersion)) {
          try {
            const rewrapped = await rewrapSecretDek(keyring, row, row);
            updates.push({
              id: row.id,
              wrappedDek: rewrapped.wrappedDek,
              dekIv: rewrapped.dekIv,
              from: row,
            });
            continue;
          } catch {
            reason = "decryption_failed";
          }
        }
        skipped.push({
          id: row.id,
          namespace: row.namespace,
          name: row.name,
          keyVersion: row.keyVersion,
          reason,
        });
      }

      if (updates.length > 0) {
        const values = sql.join(
          updates.map((update) => sql`(${update.id}, ${update.wrappedDek}, ${update.dekIv})`),
          sql`, `,
        );
        await tx
          .update(secrets)
          .set({
            wrappedDek: sql`rewrapped.wrapped_dek`,
            dekIv: sql`rewrapped.dek_iv`,
            keyVersion: activeVersion,
          })
          .from(sql`(values ${values}) as rewrapped (id, wrapped_dek, dek_iv)`)
          .where(sql`${secrets.id} = rewrapped.id`);
        await tx.insert(secretEvents).values(
          updates.map(({ from }) => ({
            id: newId(),
            secretId: from.id,
            namespace: from.namespace,
            name: from.name,
            type: "rotated" as const,
            metadata: { fromVersion: from.keyVersion, toVersion: activeVersion },
          })),
        );
      }
      return { count: rows.length, last: rows.at(-1)?.id, rotated: updates.length };
    });

    rotated += batch.rotated;
    if (batch.count < batchSize || batch.last === undefined) break;
    after = batch.last;
  }

  return { activeVersion, rotated, skipped };
}

/**
 * Whether every secret is on the keyring's active KEK version. Rows above it exist only when the
 * highest key was retired (a misconfiguration) and count as incomplete too.
 */
export async function isRotationComplete(db: Database, keyring: SecretKeyring): Promise<boolean> {
  const [row] = await db
    .select({ id: secrets.id })
    .from(secrets)
    .where(ne(secrets.keyVersion, keyring.activeVersion))
    .limit(1);
  return row === undefined;
}
