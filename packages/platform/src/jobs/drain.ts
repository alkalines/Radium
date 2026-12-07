import { and, eq, gte, lt, sql } from "drizzle-orm";

import { jobs } from "../db/schema/jobs";
import type { Database } from "../ports/types";
import { getJobDefinition } from "./registry";

export const DEFAULT_BATCH_SIZE = 10;
export const DEFAULT_LEASE_MS = 5 * 60_000;

const RETRY_BASE_MS = 5_000;
const RETRY_CAP_MS = 60 * 60_000;
const MAX_ERROR_LENGTH = 4_000;

export interface DrainOptions {
  /** Jobs claimed (and run concurrently) per drain round. */
  batchSize?: number;
  /** How long a claim holds a job; a process that dies leaves it for another drain to take over. */
  leaseMs?: number;
  /** Checked before each claim; claimed jobs always run to completion. */
  signal?: AbortSignal;
  /** Called for every failed attempt, after it has been recorded. */
  onFailure?: (failure: JobFailure) => void;
}

export interface JobFailure {
  jobId: string;
  type: string;
  attempt: number;
  error: unknown;
  /** `false` once the job is dead-lettered. */
  willRetry: boolean;
}

interface ClaimedJob {
  id: string;
  type: string;
  /** Text, not parsed: the two Postgres drivers disagree on whether they decode `jsonb`. */
  payload: string;
  attempts: number;
  max_attempts: number;
}

/**
 * Delay before the retry that follows failed attempt number `attempt` (1-based): exponential
 * from 5 s, capped at 1 h, with "equal jitter" (half fixed, half random) so jobs that failed
 * together do not retry together.
 */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
}

function describeError(error: unknown): string {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

/**
 * Claims up to `batchSize` due jobs, runs them, and records the outcome. Resolves `true` when the
 * batch was full, so more work may be waiting. Safe to run from any number of processes at once.
 *
 * Claiming is one statement: `FOR UPDATE SKIP LOCKED` picks rows nobody else is claiming and the
 * same statement marks them `running` under a fresh lease token, so no transaction is held open
 * while handlers run. Completion and failure updates are keyed on that token: a process whose
 * lease expired and was taken over cannot overwrite the new owner's outcome.
 *
 * A job whose payload no longer matches its schema is dead-lettered at once (retrying cannot
 * help). A job whose type has no handler in this process fails like any other and is retried,
 * since another process of a rolling deploy may know it; it is visible in `last_error`.
 */
export async function drainJobs(db: Database, options: DrainOptions = {}): Promise<boolean> {
  const { batchSize = DEFAULT_BATCH_SIZE, leaseMs = DEFAULT_LEASE_MS, signal, onFailure } = options;
  if (signal?.aborted) return false;

  // A job that crashed on its last attempt is never claimed again; retire it instead of leaving
  // it `running` forever.
  await db
    .update(jobs)
    .set({
      state: "dead",
      finishedAt: sql`now()`,
      lockedUntil: null,
      leaseOwner: null,
      lastError: "Lease expired during the final attempt (the process died or stalled).",
    })
    .where(
      and(
        eq(jobs.state, "running"),
        lt(jobs.lockedUntil, sql`now()`),
        gte(jobs.attempts, jobs.maxAttempts),
      ),
    );

  const owner = crypto.randomUUID();
  const claimed = await db.execute<ClaimedJob>(sql`
    with due as materialized (
      select id from jobs
      where (state = 'queued' and run_at <= now())
         or (state = 'running' and locked_until < now())
      order by run_at
      limit ${batchSize}
      for update skip locked
    )
    update jobs
    set state = 'running',
        attempts = jobs.attempts + 1,
        locked_until = now() + make_interval(secs => ${leaseMs / 1000}::float8),
        lease_owner = ${owner}
    from due
    where jobs.id = due.id
    returning jobs.id, jobs.type, jobs.payload::text as payload, jobs.attempts, jobs.max_attempts
  `);

  await Promise.all(claimed.map((job) => runClaimed(db, job, owner, onFailure)));
  return claimed.length === batchSize;
}

async function runClaimed(
  db: Database,
  job: ClaimedJob,
  owner: string,
  onFailure: DrainOptions["onFailure"],
): Promise<void> {
  const lease = and(eq(jobs.id, job.id), eq(jobs.leaseOwner, owner), eq(jobs.state, "running"));
  let error: unknown;
  let failed = true;
  let retryable = true;

  const definition = getJobDefinition(job.type);
  if (!definition?.handler) {
    error = new Error(`No handler is registered for job type "${job.type}".`);
  } else {
    const payload = definition.schema.safeParse(JSON.parse(job.payload));
    if (!payload.success) {
      error = new Error(`Payload no longer matches the schema: ${payload.error.message}`);
      retryable = false;
    } else {
      try {
        await definition.handler(payload.data, { jobId: job.id, attempt: job.attempts });
        failed = false;
      } catch (thrown) {
        error = thrown;
      }
    }
  }

  if (!failed) {
    await db
      .update(jobs)
      .set({ state: "done", finishedAt: sql`now()`, lockedUntil: null, leaseOwner: null })
      .where(lease);
    return;
  }

  const willRetry = retryable && job.attempts < job.max_attempts;
  const lastError = describeError(error);
  await db
    .update(jobs)
    .set(
      willRetry
        ? {
            state: "queued",
            runAt: sql`now() + make_interval(secs => ${retryDelayMs(job.attempts) / 1000}::float8)`,
            lastError,
            lockedUntil: null,
            leaseOwner: null,
            // The retry must not collide with, or suppress, a fresh enqueue of the same key.
            dedupeKey: null,
          }
        : {
            state: "dead",
            finishedAt: sql`now()`,
            lastError,
            lockedUntil: null,
            leaseOwner: null,
          },
    )
    .where(lease);

  onFailure?.({ jobId: job.id, type: job.type, attempt: job.attempts, error, willRetry });
}
