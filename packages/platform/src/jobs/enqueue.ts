import type { Bus } from "../ports/bus";
import type { Database } from "../ports/types";
import { jobs } from "../db/schema/jobs";
import { newId } from "../db/id";
import { getJobDefinition } from "./registry";

/** A Drizzle transaction, as handed to `db.transaction(async (tx) => ...)`. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Channel the runners listen on; published by {@link wakeJobRunners}. */
export const JOBS_WAKE_CHANNEL = "jobs:wake";

export interface EnqueueInput {
  /** A type registered with `defineJob`. */
  type: string;
  /** Validated against the job's schema now (a bad payload fails the caller, not a runner later). */
  payload: unknown;
  /** Earliest start. Defaults to now. */
  runAt?: Date;
  /**
   * Skips the insert while a job with this key is still `queued` (not yet claimed). A running job
   * does not count: work enqueued while a handler runs must run again, as the handler may already
   * have read the older state.
   */
  dedupeKey?: string;
  /** Overrides the job type's attempt limit. */
  maxAttempts?: number;
}

/**
 * Writes a job inside the caller's transaction, so it exists if and only if the mutation that
 * asked for it commits (a rolled-back transaction never runs it). Pass the `tx` of the mutation,
 * never the bare `db`.
 *
 * Nothing wakes the runners at this point: the row is invisible until commit. Call
 * {@link wakeJobRunners} after the transaction resolves for prompt pickup; without it the job
 * still runs at the next poll.
 *
 * @returns the new job id, or `null` when `dedupeKey` matched a queued job.
 */
export async function enqueue(tx: Transaction, input: EnqueueInput): Promise<string | null> {
  const definition = getJobDefinition(input.type);
  if (!definition) throw new Error(`Cannot enqueue unknown job type "${input.type}".`);

  const parsed = definition.schema.safeParse(input.payload);
  if (!parsed.success) {
    throw new Error(`Invalid payload for job "${input.type}": ${parsed.error.message}`);
  }

  const [row] = await tx
    .insert(jobs)
    .values({
      id: newId(),
      type: input.type,
      payload: input.payload,
      runAt: input.runAt,
      dedupeKey: input.dedupeKey,
      maxAttempts: input.maxAttempts ?? definition.maxAttempts,
    })
    // The dedupe index is the only unique constraint a new id can hit.
    .onConflictDoNothing()
    .returning({ id: jobs.id });

  return row?.id ?? null;
}

/**
 * Tells every server process to drain now. Call it after the transaction that enqueued committed.
 *
 * It rides the bus (Valkey) rather than Postgres `NOTIFY`: `NOTIFY` is transactional and would
 * need no "after commit" discipline, but Bun.SQL has no `LISTEN`, and one portable mechanism
 * beats a per-driver one. Delivery is best effort and a failure is swallowed, because the pollers
 * pick the row up within their idle interval anyway.
 */
export async function wakeJobRunners(bus: Bus): Promise<void> {
  try {
    await bus.publish(JOBS_WAKE_CHANNEL, "");
  } catch (error) {
    console.error("[jobs] could not publish wake", error);
  }
}
