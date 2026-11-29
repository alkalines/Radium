import { and, eq, lt, or, sql } from "drizzle-orm";

import { jobs } from "../db/schema/jobs";
import type { Database } from "../ports/types";

const DAY_MS = 24 * 60 * 60_000;

export interface JobRetention {
  /** How long `done` rows are kept. */
  doneMs: number;
  /** How long `dead` rows are kept; longer, since they exist to be inspected. */
  deadMs: number;
}

export const DEFAULT_JOB_RETENTION: JobRetention = { doneMs: 7 * DAY_MS, deadMs: 30 * DAY_MS };

/**
 * Deletes finished jobs older than the retention window. Queued and running jobs are never
 * touched, whatever their age. Ages are measured against `finished_at` on the database clock.
 *
 * @returns how many rows of each state were deleted.
 */
export async function pruneJobs(
  db: Database,
  retention: JobRetention = DEFAULT_JOB_RETENTION,
): Promise<{ done: number; dead: number }> {
  const olderThan = (ms: number) =>
    lt(jobs.finishedAt, sql`now() - make_interval(secs => ${ms / 1000}::float8)`);

  const deleted = await db
    .delete(jobs)
    .where(
      or(
        and(eq(jobs.state, "done"), olderThan(retention.doneMs)),
        and(eq(jobs.state, "dead"), olderThan(retention.deadMs)),
      ),
    )
    .returning({ state: jobs.state });

  return {
    done: deleted.filter((row) => row.state === "done").length,
    dead: deleted.filter((row) => row.state === "dead").length,
  };
}
