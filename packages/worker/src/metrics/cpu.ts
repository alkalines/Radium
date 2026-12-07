import { cpus } from "node:os";
import { WORKER_MACHINE_METRICS_MAX_CORES, type MachineMetricCpu } from "contracts/worker/metrics";

/** Cumulative per-core times in the `os.cpus()` shape (any unit, as long as it is consistent). */
export interface CpuTimes {
  user: number;
  nice: number;
  sys: number;
  irq: number;
  idle: number;
}

/** One core's cumulative times at one instant; the sampler's delta basis. */
export interface CpuCoreSample {
  times: CpuTimes;
}

/** Reads the host's per-core times; injectable so tests never depend on the real machine. */
export type CpuSource = () => readonly CpuCoreSample[];

/** Default {@link CpuSource} over `os.cpus()`. */
export function readHostCpus(): CpuCoreSample[] {
  return cpus();
}

/**
 * Create a CPU collector holding the previous tick's times in its closure.
 *
 * Utilization is only ever a ratio of deltas between two ticks: the first tick (and any tick
 * where no time advanced) reports `coresTotal` with an empty `perCorePercent` and no aggregate,
 * never a rate fabricated from a zero baseline. Per-core values are capped at
 * `WORKER_MACHINE_METRICS_MAX_CORES` with `coresTruncated` flagging the cap; percentages are
 * clamped to 0–100. A source returning no cores yields `{ available: false }`.
 */
export function createCpuCollector(source: CpuSource = readHostCpus) {
  let previous: readonly CpuCoreSample[] | undefined;

  return (): MachineMetricCpu => {
    const current = source();
    const coresTotal = current.length;
    if (coresTotal === 0) {
      previous = undefined;
      return { available: false };
    }

    const prior = previous;
    previous = current;
    const base = {
      available: true as const,
      perCorePercent: [] as number[],
      coresTotal,
      coresTruncated: coresTotal > WORKER_MACHINE_METRICS_MAX_CORES,
    };
    if (!prior) return base;

    // Only cores present at both ticks can form a delta; a hot-plugged core joins next tick.
    const common = Math.min(prior.length, current.length);
    const perCorePercent: number[] = [];
    let aggregateBusy = 0;
    let aggregateTotal = 0;
    for (let index = 0; index < common; index += 1) {
      const before = prior[index]?.times;
      const after = current[index]?.times;
      if (!before || !after) continue;
      const totalDelta =
        Math.max(0, after.user - before.user) +
        Math.max(0, after.nice - before.nice) +
        Math.max(0, after.sys - before.sys) +
        Math.max(0, after.irq - before.irq) +
        Math.max(0, after.idle - before.idle);
      const idleDelta = Math.max(0, after.idle - before.idle);
      aggregateBusy += totalDelta - idleDelta;
      aggregateTotal += totalDelta;
      perCorePercent.push(
        totalDelta > 0 ? Math.min(100, Math.max(0, (1 - idleDelta / totalDelta) * 100)) : 0,
      );
    }
    if (aggregateTotal <= 0 || perCorePercent.length === 0) return base;

    return {
      ...base,
      utilizationPercent: Math.min(100, Math.max(0, (aggregateBusy / aggregateTotal) * 100)),
      perCorePercent: perCorePercent.slice(0, WORKER_MACHINE_METRICS_MAX_CORES),
    };
  };
}
