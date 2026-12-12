import { TRPCError } from "@trpc/server";
import { workerLoadNotificationBody } from "contracts/notifications/contract";
import {
  WORKER_MACHINE_METRICS_LATEST_TTL_MS,
  WORKER_MACHINE_METRICS_MAX_HISTORY,
  WORKER_MACHINE_METRICS_MAX_PAYLOAD_BYTES,
  WORKER_MACHINE_METRICS_STALE_MS,
  machineMetricAlerts,
  machineMetricSampleSchema,
  machineMetricSnapshotSchema,
  machineMetricsStateSchema,
  type MachineMetricSample,
  type MachineMetricSnapshot,
  type MachineMetricsState,
} from "contracts/worker/metrics";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { workerMetricSamples } from "../db/schema/metrics";
import { newId } from "platform/db/id";
import { workers } from "platform/db/schema/workers";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { takeRateLimit } from "platform/rate-limit/limits";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { workerProcedure } from "./procedures";

/*
 * Worker machine metrics (`worker.machineMetrics` machine procedure; `workers.machineMetrics`
 * owner reads): emit-only bounded snapshots in the `contracts/worker/metrics` shape. The Worker
 * samples locally on its own cadence; the server stores what arrives and asks for nothing — there
 * is deliberately no downlink notice and no server-side control of sampling. Reports ride the
 * machine-authenticated `workerProcedure`, so revocation refuses the next report exactly as it
 * refuses every other machine call, and a refused report stores nothing.
 *
 * Storage is latest-plus-history: the latest snapshot is cached in Valkey (`worker:machine-metrics:
 * {workerId}`, TTL a small multiple of the cadence) for cheap owner reads, and every accepted
 * snapshot is also a durable history row. The cached copy expires on purpose; the owner read then
 * falls back to the newest history row so a disconnected Worker's snapshot stays visible as
 * last-reported (marked stale by `observedAt`), never as live values.
 *
 * On storing, the report also evaluates the snapshot against the previously stored one: a
 * resource entering the critical band (see `machineMetricAlerts`) notifies the workspace owner
 * through the host-wired best-effort notify port. That reacts to stored state only — it never
 * signals the Worker — and its failure can never refuse the report.
 */

/** Samples older than this are pruned by `pruneMachineMetrics`. */
export const WORKER_METRIC_SAMPLE_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Newest samples kept per Worker; older ones are pruned whichever bound fires first. */
export const WORKER_METRIC_SAMPLES_PER_WORKER_MAX = 10_000;

/**
 * Stores one accepted snapshot: a history row (durable) and the Valkey latest cache. The cache
 * write is best-effort — a Valkey failure must not fail the report, since the history row is the
 * record and the owner read falls back to it.
 */
export async function storeMachineMetrics(
  deps: { db: Database; kv: Kv },
  workerId: string,
  workspaceId: string,
  snapshot: MachineMetricSnapshot,
): Promise<void> {
  await deps.db.insert(workerMetricSamples).values({
    id: newId(),
    workspaceId,
    workerId,
    snapshot,
    observedAt: new Date(snapshot.observedAt),
  });
  try {
    await deps.kv.set(`worker:machine-metrics:${workerId}`, JSON.stringify(snapshot), {
      ttlMs: WORKER_MACHINE_METRICS_LATEST_TTL_MS,
    });
  } catch {
    // The history row above is the durable record; the latest cache is only a shortcut.
  }
}

/** Whether `workerId` belongs to `workspaceId` (reads never leak across workspaces). */
async function workerInWorkspace(
  db: Database,
  workspaceId: string,
  workerId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: workers.id })
    .from(workers)
    .where(and(eq(workers.id, workerId), eq(workers.workspaceId, workspaceId)));
  return row !== undefined;
}

function stateFromSnapshot(snapshot: MachineMetricSnapshot, now: number): MachineMetricsState {
  return {
    snapshot,
    observedAt: snapshot.observedAt,
    stale: now - snapshot.observedAt > WORKER_MACHINE_METRICS_STALE_MS,
  };
}

/**
 * The latest stored snapshot for one of the workspace's Workers, with honest staleness: Valkey
 * first, then the newest history row (the cache expires while the Worker is offline, but the
 * last-reported snapshot must not vanish). Returns `null` when the Worker is not in the workspace.
 */
export async function readLatestMachineMetrics(
  deps: { db: Database; kv: Kv },
  workspaceId: string,
  workerId: string,
  now: number = Date.now(),
): Promise<MachineMetricsState | null> {
  if (!(await workerInWorkspace(deps.db, workspaceId, workerId))) return null;
  const cached = await deps.kv.get(`worker:machine-metrics:${workerId}`);
  if (cached !== null) {
    const parsed = machineMetricSnapshotSchema.safeParse(JSON.parse(cached) as unknown);
    if (parsed.success && parsed.data.workerId === workerId) {
      return stateFromSnapshot(parsed.data, now);
    }
  }
  const [row] = await deps.db
    .select({ snapshot: workerMetricSamples.snapshot })
    .from(workerMetricSamples)
    .where(
      and(
        eq(workerMetricSamples.workspaceId, workspaceId),
        eq(workerMetricSamples.workerId, workerId),
      ),
    )
    .orderBy(desc(workerMetricSamples.observedAt))
    .limit(1);
  return row
    ? stateFromSnapshot(row.snapshot, now)
    : { snapshot: null, observedAt: null, stale: true };
}

/**
 * Bounded newest-first history for one of the workspace's Workers. Returns `null` when the Worker
 * is not in the workspace.
 */
export async function readMachineMetricsHistory(
  deps: { db: Database },
  workspaceId: string,
  workerId: string,
  limit: number,
): Promise<MachineMetricSample[] | null> {
  if (!(await workerInWorkspace(deps.db, workspaceId, workerId))) return null;
  const rows = await deps.db
    .select({
      observedAt: workerMetricSamples.observedAt,
      snapshot: workerMetricSamples.snapshot,
    })
    .from(workerMetricSamples)
    .where(
      and(
        eq(workerMetricSamples.workspaceId, workspaceId),
        eq(workerMetricSamples.workerId, workerId),
      ),
    )
    .orderBy(desc(workerMetricSamples.observedAt))
    .limit(limit);
  return rows.map((row) => ({ observedAt: row.observedAt.getTime(), snapshot: row.snapshot }));
}

/**
 * Set-based retention (`workers:prune`): samples past the age bound, then any beyond the
 * per-Worker count bound, oldest first. Idempotent; a second run finds nothing.
 */
export async function pruneMachineMetrics(db: Database, now: number = Date.now()) {
  return db.transaction(async (tx) => {
    const [aged] = await tx.execute<{ n: number }>(sql`
      with dead as (
        delete from worker_metric_samples
        where observed_at < ${new Date(now - WORKER_METRIC_SAMPLE_RETENTION_MS)}
        returning 1
      )
      select count(*)::int as n from dead
    `);
    const [excess] = await tx.execute<{ n: number }>(sql`
      with ranked as (
        select id, row_number() over (
          partition by worker_id order by observed_at desc, id desc
        ) as rn from worker_metric_samples
      ), dead as (
        delete from worker_metric_samples s
        using ranked r
        where s.id = r.id and r.rn > ${WORKER_METRIC_SAMPLES_PER_WORKER_MAX}
        returning 1
      )
      select count(*)::int as n from dead
    `);
    return { aged: aged?.n ?? 0, excess: excess?.n ?? 0 };
  });
}

/** Tells the owner's tabs to refetch this Worker's metrics. Call after storing. */
async function announceMachineMetrics(
  kv: Kv,
  workspace: { id: string; ownerId: string },
  workerId: string,
): Promise<void> {
  await invalidate(
    kv,
    [workspace.ownerId],
    [
      {
        path: ["workers", "machineMetrics", "latest"],
        input: { workspace: workspace.id, workerId },
      },
      {
        path: ["workers", "machineMetrics", "history"],
        input: { workspace: workspace.id, workerId },
      },
    ],
  );
}

/** Machine procedures of the `worker.machineMetrics` router (emit-only reports). */
export const machineMetricsMachineProcedures = {
  /**
   * Stores this Worker's bounded snapshot (future `observedAt` clamps to the server clock) as
   * history plus the latest cache, and tells the owner to refetch. Refused — storing nothing —
   * when the snapshot names another Worker, exceeds the payload bound, or arrives faster than the
   * named rate limit; a revoked Worker's call never reaches here (`workerProcedure`).
   */
  report: workerProcedure.input(machineMetricSnapshotSchema).mutation(async ({ ctx, input }) => {
    if (input.workerId !== ctx.worker.id) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Report worker does not match the calling Worker.",
      });
    }
    if (JSON.stringify(input).length > WORKER_MACHINE_METRICS_MAX_PAYLOAD_BYTES) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Machine metrics snapshot is too large.",
      });
    }
    const limited = await takeRateLimit(ctx.kv, "workerMachineMetrics", ctx.worker.id);
    if (!limited.ok) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Too many machine metrics reports.",
      });
    }
    const snapshot: MachineMetricSnapshot = {
      ...input,
      observedAt: Math.min(input.observedAt, Date.now()),
    };
    // The previous latest is read before storing so the high-load evaluation can edge-trigger on
    // entering the critical band; staying critical against it stays silent (see the contract's
    // `machineMetricAlerts`).
    const previous = await readLatestMachineMetrics(
      { db: ctx.db, kv: ctx.kv },
      ctx.worker.workspaceId,
      ctx.worker.id,
    );
    await storeMachineMetrics(
      { db: ctx.db, kv: ctx.kv },
      ctx.worker.id,
      ctx.worker.workspaceId,
      snapshot,
    );
    await announceMachineMetrics(
      ctx.kv,
      { id: ctx.worker.workspaceId, ownerId: ctx.worker.ownerId },
      ctx.worker.id,
    );
    // Reacting to stored state is not control of sampling: the server still asks the Worker for
    // nothing. The alert is best-effort through the host-wired notify port (a failure rolls back
    // only its savepoint, so it can never refuse this report) and announced by job, since no hook
    // runs after this procedure commits — the same posture as limit events. Owner only, like every
    // metrics read; the port itself honors the owner's `workers` category preference.
    const alerts = machineMetricAlerts(previous?.snapshot ?? null, snapshot);
    if (alerts.length > 0 && ctx.notifyBestEffort) {
      await ctx.notifyBestEffort(ctx.db, {
        userId: ctx.worker.ownerId,
        workspaceId: ctx.worker.workspaceId,
        kind: "worker_high_load",
        body: workerLoadNotificationBody({ worker: ctx.worker.name, resources: alerts }),
        announceByJob: true,
      });
    }
  }),
};

/** Owner procedures of the `workers.machineMetrics` router. Owner only, like all Worker configuration. */
export const machineMetricsOwnerProcedures = {
  /**
   * Latest snapshot for one Worker with `observedAt` staleness: a disconnected Worker's snapshot
   * reads as last-reported, never live. Refused for members by `ownedWorkspaceProcedure`.
   */
  latest: ownedWorkspaceProcedure
    .input(z.object({ workerId: workerIdSchema }))
    .output(machineMetricsStateSchema)
    .query(async ({ ctx, input }) => {
      const state = await readLatestMachineMetrics(
        { db: ctx.db, kv: ctx.kv },
        ctx.workspace.id,
        input.workerId,
      );
      if (state === null) throw new TRPCError({ code: "NOT_FOUND", message: "Worker not found." });
      return state;
    }),

  /** Bounded newest-first sample history for one Worker. */
  history: ownedWorkspaceProcedure
    .input(
      z.object({
        workerId: workerIdSchema,
        limit: z.number().int().min(1).max(WORKER_MACHINE_METRICS_MAX_HISTORY).default(60),
      }),
    )
    .output(z.array(machineMetricSampleSchema))
    .query(async ({ ctx, input }) => {
      const samples = await readMachineMetricsHistory(
        { db: ctx.db },
        ctx.workspace.id,
        input.workerId,
        input.limit,
      );
      if (samples === null)
        throw new TRPCError({ code: "NOT_FOUND", message: "Worker not found." });
      return samples;
    }),
};
