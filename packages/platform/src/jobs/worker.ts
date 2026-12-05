import { startJobRunner } from "../ports/jobs";
import type { Ports } from "../ports/types";
import { drainJobs, type DrainOptions, type JobFailure } from "./drain";
import { JOBS_WAKE_CHANNEL } from "./enqueue";

// Handler registration is the host's composition job: the host imports its handlers module
// (every domain's `defineJob`) before starting this worker, so the platform never imports
// domain code. A process that drains without registering a claimed type fails it visibly.
const POLL_MS = 5_000;

export interface JobWorkerOptions extends Pick<DrainOptions, "batchSize" | "leaseMs"> {
  /** Poll interval when no wake arrives; also the latency of a missed wake or a delayed job. */
  idleMs?: number;
  onError?: (error: unknown) => void;
  onFailure?: (failure: JobFailure) => void;
}

export interface JobWorker {
  /** Stops polling and unsubscribes; resolves after the in-flight drain finished. */
  stop(): Promise<void>;
}

/**
 * Drains the jobs outbox in this process: polls every `idleMs` and immediately after a
 * `jobs:wake` on the bus. Several server processes may each run one; `SKIP LOCKED` keeps them
 * from sharing a job.
 *
 * Takes the ports lazily and resolves them on every drain, so a Postgres/Valkey outage at boot
 * is retried with the poll instead of leaving the process without a worker. Stop it before
 * closing the ports. Edge presets have no long-lived process to poll from and replace this with
 * a scheduled drain of the same {@link drainJobs} (T13).
 */
export function startJobWorker(
  getPorts: () => Promise<Ports>,
  options: JobWorkerOptions = {},
): JobWorker {
  const {
    idleMs = POLL_MS,
    onError = (error) => console.error("[jobs] drain failed", error),
    onFailure = (failure) => {
      console.error(
        `[jobs] ${failure.type} ${failure.jobId} attempt ${failure.attempt} failed` +
          (failure.willRetry ? ", will retry" : ", dead-lettered"),
        failure.error,
      );
    },
  } = options;

  let unsubscribe: (() => Promise<void>) | undefined;

  const runner = startJobRunner({
    idleMs,
    onError,
    async drain(signal) {
      const { db, bus } = await getPorts();
      if (signal.aborted) return false;

      if (!unsubscribe) {
        try {
          unsubscribe = await bus.subscribe(JOBS_WAKE_CHANNEL, () => runner.wake());
        } catch (error) {
          // Without wakes the poll still delivers jobs; try the subscription again next round.
          onError(error);
        }
      }

      return drainJobs(db, {
        batchSize: options.batchSize,
        leaseMs: options.leaseMs,
        signal,
        onFailure,
      });
    },
  });

  return {
    async stop() {
      await runner.stop();
      await unsubscribe?.();
    },
  };
}
