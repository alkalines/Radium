import {
  machineMetricSnapshotSchema,
  type MachineMetricCpu,
  type MachineMetricDisk,
  type MachineMetricGpu,
  type MachineMetricMemory,
} from "contracts/worker/metrics";
import { createCpuCollector } from "./cpu.js";
import { createDiskCollector } from "./disk.js";
import { createGpuCollector } from "./gpu.js";
import { createMemoryCollector } from "./memory.js";
import type { MachineMetricsTransport } from "./transport.js";

/** Per-tick budget: a collector still running when it fires is abandoned for that tick. */
export const MACHINE_METRICS_TICK_DEADLINE_MS = 3_000;

/** One section collector; `signal` fires when the tick deadline or shutdown aborts the tick. */
export type MachineMetricsCollector<Section> = (signal: AbortSignal) => Promise<Section> | Section;

/** The four independent section collectors a snapshot is assembled from. */
export interface MachineMetricsCollectors {
  cpu: MachineMetricsCollector<MachineMetricCpu>;
  memory: MachineMetricsCollector<MachineMetricMemory>;
  disk: MachineMetricsCollector<MachineMetricDisk>;
  gpu: MachineMetricsCollector<MachineMetricGpu>;
}

/** Sampler construction: identity, the already-resolved cadence, and test seams. */
export interface MachineMetricsOptions {
  workerId: string;
  /** Sampling cadence in ms, resolved by the caller (see `metrics/config.ts`); never read here. */
  intervalMs: number;
  /** Per-tick deadline in ms; defaults to {@link MACHINE_METRICS_TICK_DEADLINE_MS}. */
  tickDeadlineMs?: number;
  /** Collector overrides for tests; missing sections use the host collectors. */
  collectors?: Partial<MachineMetricsCollectors>;
  /** Clock seam for `observedAt`. */
  now?: () => number;
}

/** Machine-metrics sampling lifecycle, driven by the control connection like presence. */
export interface MachineMetricsSampler {
  /** Sample immediately and then every interval while connected; stop when disconnected. */
  setAvailable(available: boolean): void;
  /** Resolves when any tick in progress has finished; for shutdown and tests. */
  idle(): Promise<void>;
  /** Stop sampling and abort any tick in progress; safe to call repeatedly. */
  close(): void;
}

/**
 * Sample one bounded machine snapshot per tick while the control connection is available, and
 * report it through `transport`. Emit-only and never fatal:
 *
 * - collectors run concurrently under one per-tick deadline; a collector that rejects, throws or
 *   overruns marks only its own section `{ available: false }` for that tick and is abandoned,
 *   never queued for a catch-up tick, and its late settlement cannot reject unhandled;
 * - the assembled snapshot is validated against the contract schema and dropped silently when
 *   invalid — an invalid snapshot is never sent;
 * - a rejected report (rate-limited, revoked, malformed) is dropped and sampling continues;
 * - sampling runs on its own timers and promises only, never on the task/ACP consumption path.
 *
 * Baselines for delta collectors (CPU times, disk counters) live in the collector closures, so
 * first-tick honesty (no fabricated rates) falls out of the collectors themselves.
 */
export function startMachineMetrics(
  transport: MachineMetricsTransport,
  options: MachineMetricsOptions,
): MachineMetricsSampler {
  const collectors: MachineMetricsCollectors = {
    cpu: options.collectors?.cpu ?? createCpuCollector(),
    memory: options.collectors?.memory ?? createMemoryCollector(),
    disk: options.collectors?.disk ?? createDiskCollector(),
    gpu: options.collectors?.gpu ?? createGpuCollector(),
  };
  const now = options.now ?? Date.now;
  const deadlineMs = options.tickDeadlineMs ?? MACHINE_METRICS_TICK_DEADLINE_MS;

  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let sampling = false;
  let running: Promise<void> = Promise.resolve();
  let tickController: AbortController | undefined;

  async function collectSection<Section>(
    collect: MachineMetricsCollector<Section>,
    unavailable: Section,
    signal: AbortSignal,
    deadline: Promise<unknown>,
  ): Promise<Section> {
    // The catch inside the attempt means a collector abandoned by the deadline can never
    // become an unhandled rejection when it eventually settles.
    const attempt = (async (): Promise<Section> => {
      try {
        return await collect(signal);
      } catch {
        return unavailable;
      }
    })();
    return Promise.race([attempt, deadline.then(() => unavailable)]);
  }

  async function tick(): Promise<void> {
    const controller = new AbortController();
    tickController = controller;
    const deadline = Promise.withResolvers<void>();
    const deadlineTimer = setTimeout(() => {
      controller.abort();
      deadline.resolve();
    }, deadlineMs);
    try {
      const observedAt = Math.floor(now());
      const [cpu, memory, disk, gpu] = await Promise.all([
        collectSection<MachineMetricCpu>(
          collectors.cpu,
          { available: false },
          controller.signal,
          deadline.promise,
        ),
        collectSection<MachineMetricMemory>(
          collectors.memory,
          { available: false },
          controller.signal,
          deadline.promise,
        ),
        collectSection<MachineMetricDisk>(
          collectors.disk,
          { available: false },
          controller.signal,
          deadline.promise,
        ),
        collectSection<MachineMetricGpu>(
          collectors.gpu,
          { available: false },
          controller.signal,
          deadline.promise,
        ),
      ]);
      if (closed) return;
      const parsed = machineMetricSnapshotSchema.safeParse({
        workerId: options.workerId,
        observedAt,
        cpu,
        memory,
        disk,
        gpu,
      });
      if (!parsed.success) return;
      await transport.report(parsed.data).catch(() => undefined);
    } catch {
      // A tick must never surface an error: sampling is advisory and dropped work is dropped.
    } finally {
      clearTimeout(deadlineTimer);
      if (tickController === controller) tickController = undefined;
    }
  }

  function trigger() {
    if (closed || sampling) return;
    sampling = true;
    running = tick().finally(() => {
      sampling = false;
    });
  }

  function stop() {
    clearInterval(timer);
    timer = undefined;
  }

  return {
    setAvailable(available) {
      if (closed) return;
      if (!available) {
        stop();
        return;
      }
      if (timer) return;
      trigger();
      timer = setInterval(trigger, options.intervalMs);
    },
    idle: () => running,
    close() {
      closed = true;
      stop();
      tickController?.abort();
    },
  };
}
