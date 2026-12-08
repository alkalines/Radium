import { readFile } from "node:fs/promises";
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
export type CpuSource = () => readonly CpuCoreSample[] | Promise<readonly CpuCoreSample[]>;

/**
 * Parse `/proc/stat` per-core lines (`cpu0`, `cpu1`, …; the aggregate `cpu` line is skipped)
 * into collector times. Field mapping follows btop/htop: idle time is `idle + iowait`, and
 * `sys` carries `system + softirq + steal` (guest time stays inside `user`/`nice`, as the kernel
 * already counts it there). Counting iowait as idle is load-bearing, not a preference: on Linux,
 * deep-idle cores can account nearly all elapsed time in the iowait field, and a reader that
 * drops iowait (libuv's `os.cpus()` does) sees a near-zero total with zero idle and reports a
 * phantom 100% for cores doing no work — while `/proc/stat` readers like btop report ~0%.
 */
export function parseProcStat(text: string): CpuCoreSample[] {
  const byIndex: { index: number; sample: CpuCoreSample }[] = [];
  for (const line of text.split("\n")) {
    const match = /^cpu(\d+)\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    const fields = (match[2] ?? "").trim().split(/\s+/).map(Number);
    if (fields.length < 8 || fields.some((value) => !Number.isFinite(value))) continue;
    const [user, nice, system, idle, iowait, irq, softirq, steal] = fields as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    byIndex.push({
      index: Number(match[1]),
      sample: {
        times: {
          user: user ?? 0,
          nice: nice ?? 0,
          sys: (system ?? 0) + (softirq ?? 0) + (steal ?? 0),
          irq: irq ?? 0,
          idle: (idle ?? 0) + (iowait ?? 0),
        },
      },
    });
  }
  return byIndex.sort((a, b) => a.index - b.index).map((entry) => entry.sample);
}

/** Default {@link CpuSource}: `/proc/stat` on Linux (see {@link parseProcStat} for why not `os.cpus()`), else `os.cpus()`. */
export async function readHostCpus(): Promise<CpuCoreSample[]> {
  if (process.platform === "linux") {
    try {
      const parsed = parseProcStat(await readFile("/proc/stat", "utf8"));
      if (parsed.length > 0) return parsed;
    } catch {
      // Fall through to os.cpus() below: a missing/unreadable /proc/stat must not lose the section.
    }
  }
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

  return async (): Promise<MachineMetricCpu> => {
    const current = await source();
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
