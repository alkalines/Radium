import { z } from "zod";

import { workerIdSchema } from "./chat-tools";

/*
 * Machine-metrics contract shared by the Worker sampler, the server and the web
 * (worker-machine-metrics change).
 *
 * Monitoring is emit-only: the Worker samples locally and reports bounded snapshots through a
 * machine-authenticated procedure; the server never queries, configures or acknowledges the
 * sampler, and no downlink notice exists for metrics. A section whose source is missing on the
 * host (no GPU tooling, a platform without disk counters) is `{ available: false }` — values are
 * never fabricated or zero-filled as if measured, and one failing collector never fails the rest
 * of the snapshot. Snapshots carry machine and device aggregates only: no process lists, command
 * lines, file names beyond mount points, environment values, prompts or credentials.
 */

// ---------------------------------------------------------------------------------------------
// Bounds and timing
// ---------------------------------------------------------------------------------------------

/** Default local sampling cadence; aligned with the 20 s presence heartbeat. */
export const WORKER_MACHINE_METRICS_INTERVAL_MS = 20_000;
/** Lowest configurable sampling cadence, so a misconfiguration cannot flood the server. */
export const WORKER_MACHINE_METRICS_MIN_INTERVAL_MS = 10_000;
/** How long the server keeps the latest snapshot cached per Worker (a small multiple of cadence). */
export const WORKER_MACHINE_METRICS_LATEST_TTL_MS = 180_000;
/** A snapshot older than this is presented as stale (last-reported), never as current. */
export const WORKER_MACHINE_METRICS_STALE_MS = 120_000;
/** Per-core CPU percentages one snapshot may carry; beyond this the snapshot flags truncation. */
export const WORKER_MACHINE_METRICS_MAX_CORES = 256;
/** GPU devices one snapshot may carry. */
export const WORKER_MACHINE_METRICS_MAX_GPUS = 16;
/** Mounts one snapshot may carry; beyond this the snapshot flags truncation. */
export const WORKER_MACHINE_METRICS_MAX_MOUNTS = 32;
/** Largest serialized snapshot the server accepts, enforced beside the schema bounds. */
export const WORKER_MACHINE_METRICS_MAX_PAYLOAD_BYTES = 32 * 1024;
/** Most history samples one owner read may return. */
export const WORKER_MACHINE_METRICS_MAX_HISTORY = 240;

// ---------------------------------------------------------------------------------------------
// Snapshot sections
// ---------------------------------------------------------------------------------------------

const percent = z.number().min(0).max(100);
const bytes = z.number().int().nonnegative();

/** CPU utilization in percent, aggregate and per core; first tick after start has no delta yet. */
export const machineMetricCpuSchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(false) }).strict(),
  z
    .object({
      available: z.literal(true),
      /** Aggregate utilization; absent on the first tick, never computed from a zero baseline. */
      utilizationPercent: percent.optional(),
      /** Per-core utilization, capped at WORKER_MACHINE_METRICS_MAX_CORES entries. */
      perCorePercent: z.array(percent).max(WORKER_MACHINE_METRICS_MAX_CORES),
      /** Total logical cores on the host, before the per-core cap. */
      coresTotal: bytes,
      /** True when per-core values were capped and some cores are not listed. */
      coresTruncated: z.boolean(),
    })
    .strict(),
]);
export type MachineMetricCpu = z.infer<typeof machineMetricCpuSchema>;

/** RAM totals in bytes. */
export const machineMetricMemorySchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(false) }).strict(),
  z
    .object({
      available: z.literal(true),
      totalBytes: bytes,
      usedBytes: bytes,
      /** Memory available for new allocations; absent where the platform exposes no such figure. */
      availableBytes: bytes.optional(),
    })
    .strict(),
]);
export type MachineMetricMemory = z.infer<typeof machineMetricMemorySchema>;

/** One mount's space in bytes; the mount point is the only path a snapshot may name. */
export const machineMetricMountSchema = z
  .object({
    mountPoint: z.string().min(1).max(255),
    totalBytes: bytes,
    freeBytes: bytes,
  })
  .strict();
export type MachineMetricMount = z.infer<typeof machineMetricMountSchema>;

/** Disk throughput (counter deltas) and per-mount space. */
export const machineMetricDiskSchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(false) }).strict(),
  z
    .object({
      available: z.literal(true),
      /** Read throughput; absent on the first tick, never computed from a zero baseline. */
      readBytesPerSecond: bytes.optional(),
      /** Write throughput; absent on the first tick, never computed from a zero baseline. */
      writeBytesPerSecond: bytes.optional(),
      mounts: z.array(machineMetricMountSchema).max(WORKER_MACHINE_METRICS_MAX_MOUNTS),
      /** True when the mount list was capped and some mounts are not listed. */
      mountsTruncated: z.boolean(),
    })
    .strict(),
]);
export type MachineMetricDisk = z.infer<typeof machineMetricDiskSchema>;

/** One GPU device as reported by host tooling the Worker already has; nothing is installed. */
export const machineMetricGpuDeviceSchema = z
  .object({
    index: bytes,
    vendor: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(128).optional(),
    utilizationPercent: percent.optional(),
    vramUsedBytes: bytes.optional(),
    vramTotalBytes: bytes.optional(),
    temperatureCelsius: z.number().min(0).max(200).optional(),
    powerWatts: z.number().min(0).max(100_000).optional(),
  })
  .strict();
export type MachineMetricGpuDevice = z.infer<typeof machineMetricGpuDeviceSchema>;

/** Per-device GPU figures, present only where the host tooling reports them. */
export const machineMetricGpuSchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(false) }).strict(),
  z
    .object({
      available: z.literal(true),
      devices: z.array(machineMetricGpuDeviceSchema).max(WORKER_MACHINE_METRICS_MAX_GPUS),
    })
    .strict(),
]);
export type MachineMetricGpu = z.infer<typeof machineMetricGpuSchema>;

/** One bounded machine snapshot as sampled and reported by a Worker. */
export const machineMetricSnapshotSchema = z
  .object({
    workerId: workerIdSchema,
    /** Epoch ms when the Worker sampled this snapshot. */
    observedAt: z.number().int().nonnegative(),
    cpu: machineMetricCpuSchema,
    memory: machineMetricMemorySchema,
    disk: machineMetricDiskSchema,
    gpu: machineMetricGpuSchema,
  })
  .strict();
export type MachineMetricSnapshot = z.infer<typeof machineMetricSnapshotSchema>;

// ---------------------------------------------------------------------------------------------
// Owner reads
// ---------------------------------------------------------------------------------------------

/** Latest stored snapshot with its staleness, as presented to the workspace owner. */
export const machineMetricsStateSchema = z
  .object({
    snapshot: machineMetricSnapshotSchema.nullable(),
    observedAt: z.number().int().nonnegative().nullable(),
    stale: z.boolean(),
  })
  .strict();
export type MachineMetricsState = z.infer<typeof machineMetricsStateSchema>;

/** One retained history sample. */
export const machineMetricSampleSchema = z
  .object({
    observedAt: z.number().int().nonnegative(),
    snapshot: machineMetricSnapshotSchema,
  })
  .strict();
export type MachineMetricSample = z.infer<typeof machineMetricSampleSchema>;
