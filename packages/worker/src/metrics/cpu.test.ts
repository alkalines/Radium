import { describe, expect, test } from "vitest";
import { WORKER_MACHINE_METRICS_MAX_CORES } from "contracts/worker/metrics";
import { createCpuCollector, type CpuCoreSample } from "./cpu.js";

function core(user: number, idle: number): CpuCoreSample {
  return { times: { user, nice: 0, sys: 0, irq: 0, idle } };
}

describe("createCpuCollector", () => {
  test("first tick reports cores with no fabricated utilization", () => {
    const collect = createCpuCollector(() => [core(100, 900), core(200, 800)]);
    expect(collect()).toEqual({
      available: true,
      perCorePercent: [],
      coresTotal: 2,
      coresTruncated: false,
    });
  });

  test("second tick reports aggregate and per-core deltas, clamped", () => {
    const frames = [
      [core(100, 900), core(0, 1000)],
      [core(300, 1000), core(250, 1750)],
    ];
    let index = 0;
    const collect = createCpuCollector(() => frames[index++]!);
    collect();
    // Core 0: busy 200 of 300 total; core 1: busy 250 of 1000 total.
    const second = collect();
    if (!second.available) throw new Error("expected available cpu");
    expect(second.utilizationPercent).toBeCloseTo((450 / 1300) * 100);
    expect(second.perCorePercent[0]).toBeCloseTo((200 / 300) * 100);
    expect(second.perCorePercent[1]).toBe(25);
    expect(second.coresTotal).toBe(2);
    expect(second.coresTruncated).toBe(false);
  });

  test("per-core list is capped and truncation is flagged beyond the cap", () => {
    const many = Array.from({ length: WORKER_MACHINE_METRICS_MAX_CORES + 5 }, () => core(0, 0));
    let frame = many;
    const collect = createCpuCollector(() => frame);
    expect(collect()).toEqual({
      available: true,
      perCorePercent: [],
      coresTotal: WORKER_MACHINE_METRICS_MAX_CORES + 5,
      coresTruncated: true,
    });
    frame = many.map(() => core(50, 50));
    const second = collect();
    if (!second.available) throw new Error("expected available cpu");
    expect(second.perCorePercent).toHaveLength(WORKER_MACHINE_METRICS_MAX_CORES);
    expect(second.coresTruncated).toBe(true);
    expect(second.utilizationPercent).toBe(50);
  });

  test("no cores is unavailable, never zero-filled", () => {
    const collect = createCpuCollector(() => []);
    expect(collect()).toEqual({ available: false });
  });
});
