import type { MachineMetricSnapshot } from "contracts/worker/metrics";
import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { workers } from "platform/db/schema/workers";
import { workspaces } from "platform/db/schema/workspaces";

/*
 * Worker machine-metrics samples (`src/workers/metrics.ts`): one bounded snapshot per accepted
 * report, retained under a fixed age/count bound enforced by `pruneMachineMetrics`. The snapshot
 * is machine aggregates only (contracts/worker/metrics) — no process or file detail is stored.
 */

/** One accepted machine-metrics snapshot from a Worker, workspace-scoped like every domain row. */
export const workerMetricSamples = pgTable(
  "worker_metric_samples",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    workerId: text("worker_id")
      .notNull()
      .references(() => workers.id, { onDelete: "cascade" }),
    snapshot: jsonb("snapshot").$type<MachineMetricSnapshot>().notNull(),
    /** Server-clamped observation time (a future Worker clock never lands in the future). */
    observedAt: timestamp("observed_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("worker_metric_samples_worker_id_observed_at_idx").on(table.workerId, table.observedAt),
    index("worker_metric_samples_workspace_id_idx").on(table.workspaceId),
  ],
);

export type WorkerMetricSampleRow = typeof workerMetricSamples.$inferSelect;
