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
 * lines, file names beyond mount points, environment values, prompts or credentials. Disk mounts
 * are real mounted partitions only (see the Worker collector); the 80%/90% bands below are shared
 * by the owner's meter dialog and the server's high-load notification producer.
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
/** Utilization at or above this percent styles a meter elevated; below it a meter is normal. */
export const WORKER_MACHINE_METRICS_ELEVATED_PERCENT = 80;
/** Utilization at or above this percent styles a meter critical and, on entry, alerts the owner. */
export const WORKER_MACHINE_METRICS_CRITICAL_PERCENT = 90;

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

// ---------------------------------------------------------------------------------------------
// Bands and high-load alerts
// ---------------------------------------------------------------------------------------------

/** Display/alert band of one utilization figure; the dialog's meter colors and the alert edge share it. */
export type MachineMetricBand = "normal" | "elevated" | "critical";

/** The band of `percent`: below the elevated bound, elevated until the critical bound, then critical. */
export function machineMetricBand(percent: number): MachineMetricBand {
  if (percent >= WORKER_MACHINE_METRICS_CRITICAL_PERCENT) return "critical";
  if (percent >= WORKER_MACHINE_METRICS_ELEVATED_PERCENT) return "elevated";
  return "normal";
}

/** `used` as a percent of `total`; a zero total has no meaningful fraction and reads as 0. */
export function machineMetricUsedPercent(usedBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100));
}

/** One resource that crossed into the critical band between two snapshots. */
export type MachineMetricAlert = {
  /** Stable cross-snapshot key: `cpu`, `memory`, `gpu:{index}:utilization|vram`, or `disk:{mountPoint}`. */
  resource: string;
  /** Short human label for the sealed notification body, e.g. `CPU` or `Disk /`. */
  label: string;
  /** The current snapshot's percent for the resource (0–100, unrounded). */
  percent: number;
};

type ResourceReading = { label: string; percent: number };

/** Every measured resource of one snapshot as a percent, keyed for cross-snapshot comparison. */
function resourcePercents(snapshot: MachineMetricSnapshot): Map<string, ResourceReading> {
  const readings = new Map<string, ResourceReading>();
  if (snapshot.cpu.available && snapshot.cpu.utilizationPercent !== undefined) {
    readings.set("cpu", { label: "CPU", percent: snapshot.cpu.utilizationPercent });
  }
  if (snapshot.memory.available) {
    readings.set("memory", {
      label: "Memory",
      percent: machineMetricUsedPercent(snapshot.memory.usedBytes, snapshot.memory.totalBytes),
    });
  }
  if (snapshot.gpu.available) {
    for (const device of snapshot.gpu.devices) {
      const name = device.model ? `GPU ${device.index}: ${device.model}` : `GPU ${device.index}`;
      if (device.utilizationPercent !== undefined) {
        readings.set(`gpu:${device.index}:utilization`, {
          label: `${name} utilization`,
          percent: device.utilizationPercent,
        });
      }
      if (device.vramUsedBytes !== undefined && device.vramTotalBytes !== undefined) {
        readings.set(`gpu:${device.index}:vram`, {
          label: `${name} VRAM`,
          percent: machineMetricUsedPercent(device.vramUsedBytes, device.vramTotalBytes),
        });
      }
    }
  }
  if (snapshot.disk.available) {
    for (const mount of snapshot.disk.mounts) {
      readings.set(`disk:${mount.mountPoint}`, {
        label: `Disk ${mount.mountPoint}`,
        percent: machineMetricUsedPercent(mount.totalBytes - mount.freeBytes, mount.totalBytes),
      });
    }
  }
  return readings;
}

/**
 * Resources entering the critical band in `current`: at or above the critical bound now, while
 * `previous` (the last stored snapshot) had the resource below it or did not measure it. Staying
 * critical therefore never re-alerts, the elevated band alone never alerts, and a `null` previous
 * (first-ever snapshot) alerts for every critical resource. Pure: the caller decides delivery.
 */
export function machineMetricAlerts(
  previous: MachineMetricSnapshot | null,
  current: MachineMetricSnapshot,
): MachineMetricAlert[] {
  const before = previous ? resourcePercents(previous) : new Map<string, ResourceReading>();
  const alerts: MachineMetricAlert[] = [];
  for (const [resource, reading] of resourcePercents(current)) {
    const prior = before.get(resource)?.percent;
    if (
      reading.percent >= WORKER_MACHINE_METRICS_CRITICAL_PERCENT &&
      (prior === undefined || prior < WORKER_MACHINE_METRICS_CRITICAL_PERCENT)
    ) {
      alerts.push({ resource, label: reading.label, percent: reading.percent });
    }
  }
  return alerts;
}

/** Resources of one snapshot already at or above the critical bound (no previous to compare). */
export function machineMetricCritical(snapshot: MachineMetricSnapshot): MachineMetricAlert[] {
  const critical: MachineMetricAlert[] = [];
  for (const [resource, reading] of resourcePercents(snapshot)) {
    if (reading.percent >= WORKER_MACHINE_METRICS_CRITICAL_PERCENT) {
      critical.push({ resource, label: reading.label, percent: reading.percent });
    }
  }
  return critical;
}
