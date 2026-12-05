import { and, inArray, lt, notExists, sql } from "drizzle-orm";

import { chatFiles, files } from "platform/db/schema/files";
import type { Blobs } from "platform/ports/blobs";
import type { Database } from "platform/ports/types";

/** Uploads no chat ever referenced (removed attachment, closed tab) are deleted after this. */
export const PENDING_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

const BATCH_SIZE = 500;
const MAX_BATCHES = 100;
const BLOB_CONCURRENCY = 16;

/**
 * Deletes files nothing references (no `chat_files` row) that are older than
 * {@link PENDING_UPLOAD_TTL_MS}: the row first, set-based in batches, then the blob. The blob
 * store has no transaction with Postgres, so a crash or a failed `removeItem` between the two
 * leaves an orphan blob (counted in `blobFailures`, never retried: orphan blobs are not scanned
 * for). A missing blob is not an error. Rows are locked `FOR UPDATE SKIP LOCKED` while selected,
 * which conflicts with the `FOR KEY SHARE` lock `linkChatFiles` holds: a file being linked is
 * skipped, and a file the sweep took makes a concurrent link fail with `NOT_FOUND`.
 */
export async function sweepFiles(
  ports: { db: Database; blobs: Blobs },
  now: Date = new Date(),
): Promise<{ files: number; blobFailures: number }> {
  const cutoff = new Date(now.getTime() - PENDING_UPLOAD_TTL_MS);
  let deleted = 0;
  let blobFailures = 0;

  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const doomed = ports.db
      .select({ id: files.id })
      .from(files)
      .where(
        and(
          lt(files.createdAt, cutoff),
          notExists(
            ports.db
              .select({ one: sql`1` })
              .from(chatFiles)
              .where(sql`${chatFiles.fileId} = ${files.id}`),
          ),
        ),
      )
      .limit(BATCH_SIZE)
      .for("update", { skipLocked: true });
    const rows = await ports.db
      .delete(files)
      .where(inArray(files.id, doomed))
      .returning({ id: files.id });

    for (let start = 0; start < rows.length; start += BLOB_CONCURRENCY) {
      const results = await Promise.allSettled(
        rows.slice(start, start + BLOB_CONCURRENCY).map(({ id }) => ports.blobs.removeItem(id)),
      );
      blobFailures += results.filter((result) => result.status === "rejected").length;
    }

    deleted += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }

  return { files: deleted, blobFailures };
}
