import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/** Lifecycle of a job row. `done` and `dead` are terminal; both are kept until pruned. */
export const jobStates = ["queued", "running", "done", "dead"] as const;
export type JobState = (typeof jobStates)[number];

/**
 * The jobs outbox (replaces `ctx.scheduler.runAfter`). Rows are inserted in the caller's
 * transaction, claimed by the runner with `FOR UPDATE SKIP LOCKED` and leased through
 * `locked_until`; `src/jobs/` owns every transition. Timestamps are `timestamptz` and compared
 * against the database clock (`now()`), so processes with skewed clocks agree on leases and due
 * times. There is no foreign key: a job is not owned by a domain row, and handlers must tolerate
 * the rows they refer to having been deleted.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    /** Handler name from `defineJob`. */
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    state: text("state", { enum: jobStates }).notNull().default("queued"),
    /** Earliest time a `queued` job may be claimed; moved forward by retry backoff. */
    runAt: timestamp("run_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    /** Claims so far, counted when claimed so a crash mid-run still consumes an attempt. */
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    /** At most one `queued` job per key: enqueueing it again before it is claimed is a no-op. */
    dedupeKey: text("dedupe_key"),
    /** While `running`: when the claim expires and another drain may take the job over. */
    lockedUntil: timestamp("locked_until", { withTimezone: true, mode: "date" }),
    /** While `running`: the claim token; completion and failure only apply to the current owner. */
    leaseOwner: text("lease_owner"),
    /** Error of the latest failed attempt, kept on `queued` rows awaiting retry and on `dead` rows. */
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    /** Set on `done` and `dead`; drives pruning. */
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    // Claim: due queued jobs in run order.
    index("jobs_queued_idx")
      .on(table.runAt)
      .where(sql`${table.state} = 'queued'`),
    // Claim: running jobs whose lease expired.
    index("jobs_running_idx")
      .on(table.lockedUntil)
      .where(sql`${table.state} = 'running'`),
    // Pruning: terminal rows by age.
    index("jobs_finished_idx")
      .on(table.finishedAt)
      .where(sql`${table.finishedAt} is not null`),
    uniqueIndex("jobs_dedupe_key_idx")
      .on(table.dedupeKey)
      .where(sql`${table.state} = 'queued' and ${table.dedupeKey} is not null`),
  ],
);
