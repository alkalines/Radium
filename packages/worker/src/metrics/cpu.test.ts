import { describe, expect, test } from "vitest";
import { WORKER_MACHINE_METRICS_MAX_CORES } from "contracts/worker/metrics";
import { createCpuCollector, parseProcStat, type CpuCoreSample } from "./cpu.js";

function core(user: number, idle: number): CpuCoreSample {
  return { times: { user, nice: 0, sys: 0, irq: 0, idle } };
}

describe("parseProcStat", () => {
  test("maps idle+iowait to idle and system+softirq+steal to sys, skipping the aggregate line", () => {
    const text = [
      "cpu  1000 0 500 8000 200 10 5 1 0 0",
      "cpu1 300 10 100 900 50 4 2 1 0 0",
      "cpu0 700 20 400 7100 150 6 3 0 0 0",
      "intr 123",
    ].join("\n");
    // Sorted by core index; cpu0: idle 7100+150, sys 400+3+0.
    expect(parseProcStat(text)).toEqual([
      { times: { user: 700, nice: 20, sys: 403, irq: 6, idle: 7250 } },
      { times: { user: 300, nice: 10, sys: 103, irq: 4, idle: 950 } },
    ]);
  });
});

describe("createCpuCollector", () => {
  test("first tick reports cores with no fabricated utilization", async () => {
    const collect = createCpuCollector(() => [core(100, 900), core(200, 800)]);
    await expect(collect()).resolves.toEqual({
      available: true,
      perCorePercent: [],
      coresTotal: 2,
      coresTruncated: false,
    });
  });

  test("second tick reports aggregate and per-core deltas, clamped", async () => {
    const frames = [
      [core(100, 900), core(0, 1000)],
      [core(300, 1000), core(250, 1750)],
    ];
    let index = 0;
    const collect = createCpuCollector(() => frames[index++]!);
    await collect();
    // Core 0: busy 200 of 300 total; core 1: busy 250 of 1000 total.
    const second = await collect();
    if (!second.available) throw new Error("expected available cpu");
    expect(second.utilizationPercent).toBeCloseTo((450 / 1300) * 100);
    expect(second.perCorePercent[0]).toBeCloseTo((200 / 300) * 100);
    expect(second.perCorePercent[1]).toBe(25);
    expect(second.coresTotal).toBe(2);
    expect(second.coresTruncated).toBe(false);
  });

  test("per-core list is capped and truncation is flagged beyond the cap", async () => {
    const many = Array.from({ length: WORKER_MACHINE_METRICS_MAX_CORES + 5 }, () => core(0, 0));
    let frame = many;
    const collect = createCpuCollector(() => frame);
    await expect(collect()).resolves.toEqual({
      available: true,
      perCorePercent: [],
      coresTotal: WORKER_MACHINE_METRICS_MAX_CORES + 5,
      coresTruncated: true,
    });
    frame = many.map(() => core(50, 50));
    const second = await collect();
    if (!second.available) throw new Error("expected available cpu");
    expect(second.perCorePercent).toHaveLength(WORKER_MACHINE_METRICS_MAX_CORES);
    expect(second.coresTruncated).toBe(true);
    expect(second.utilizationPercent).toBe(50);
  });

  test("no cores is unavailable, never zero-filled", async () => {
    const collect = createCpuCollector(() => []);
    await expect(collect()).resolves.toEqual({ available: false });
  });

  test("iowait-accounted idle time is idle, not phantom 100% (the os.cpus()/btop mismatch)", async () => {
    // /proc/stat frames: cpu0 spends the interval almost entirely in iowait (deep idle on
    // some Linux hosts), cpu1 is genuinely pegged in user time. Reading iowait as busy —
    // what libuv's os.cpus() effectively does by dropping the field — reports cpu0 at 100%.
    const frames = [
      ["cpu0 0 0 0 1000 0 0 0 0", "cpu1 0 0 0 1000 0 0 0 0"].join("\n"),
      ["cpu0 10 0 0 1010 180 0 0 0", "cpu1 200 0 0 1000 0 0 0 0"].join("\n"),
    ];
    let index = 0;
    const collect = createCpuCollector(() => parseProcStat(frames[index++]!));
    await collect();
    const second = await collect();
    if (!second.available) throw new Error("expected available cpu");
    // cpu0: busy 10 of 200 total; cpu1: busy 200 of 200.
    expect(second.perCorePercent[0]).toBeCloseTo(5);
    expect(second.perCorePercent[1]).toBe(100);
    expect(second.utilizationPercent).toBeCloseTo((210 / 400) * 100);
  });
});
