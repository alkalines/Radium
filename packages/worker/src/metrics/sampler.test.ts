import { afterEach, describe, expect, test, vi } from "vitest";
import type {
  MachineMetricCpu,
  MachineMetricDisk,
  MachineMetricGpu,
  MachineMetricMemory,
  MachineMetricSnapshot,
} from "contracts/worker/metrics";
import { startMachineMetrics, type MachineMetricsCollectors } from "./sampler.js";
import type { MachineMetricsTransport } from "./transport.js";

const NOW = 1_800_000_000_000;
const INTERVAL = 20_000;

const cpu: MachineMetricCpu = {
  available: true,
  perCorePercent: [],
  coresTotal: 4,
  coresTruncated: false,
};
const memory: MachineMetricMemory = {
  available: true,
  totalBytes: 16_000,
  usedBytes: 8_000,
  availableBytes: 8_000,
};
const disk: MachineMetricDisk = { available: true, mounts: [], mountsTruncated: false };
const gpu: MachineMetricGpu = { available: false };

function fakeCollectors(
  overrides: Partial<MachineMetricsCollectors> = {},
): MachineMetricsCollectors {
  return {
    cpu: () => cpu,
    memory: async () => memory,
    disk: async () => disk,
    gpu: async () => gpu,
    ...overrides,
  };
}

function fakeTransport() {
  const reports: MachineMetricSnapshot[] = [];
  const transport: MachineMetricsTransport = {
    report: async (snapshot) => {
      reports.push(snapshot);
    },
  };
  return { transport, reports };
}

function start(
  transport: MachineMetricsTransport,
  collectors: Partial<MachineMetricsCollectors> = {},
  overrides: { tickDeadlineMs?: number; now?: () => number } = {},
) {
  return startMachineMetrics(transport, {
    workerId: "worker-1",
    intervalMs: INTERVAL,
    collectors: fakeCollectors(collectors),
    now: overrides.now ?? (() => NOW),
    ...(overrides.tickDeadlineMs !== undefined ? { tickDeadlineMs: overrides.tickDeadlineMs } : {}),
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("startMachineMetrics", () => {
  test("reports on connect and every interval while available, then stops", async () => {
    vi.useFakeTimers();
    const { transport, reports } = fakeTransport();
    const sampler = start(transport);

    sampler.setAvailable(false);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(reports).toEqual([]);

    sampler.setAvailable(true);
    sampler.setAvailable(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual({
      workerId: "worker-1",
      observedAt: NOW,
      cpu,
      memory,
      disk,
      gpu,
    });

    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(reports).toHaveLength(3);

    sampler.setAvailable(false);
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(reports).toHaveLength(3);

    sampler.close();
    sampler.setAvailable(true);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(reports).toHaveLength(3);
  });

  test("a throwing collector marks only its section unavailable", async () => {
    const { transport, reports } = fakeTransport();
    const sampler = start(transport, {
      disk: async () => {
        throw new Error("counters gone");
      },
    });
    sampler.setAvailable(true);
    await sampler.idle();
    sampler.close();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.cpu).toEqual(cpu);
    expect(reports[0]?.disk).toEqual({ available: false });
    expect(reports[0]?.gpu).toEqual(gpu);
  });

  test("a rejected report is dropped and sampling continues next tick", async () => {
    vi.useFakeTimers();
    const reports: MachineMetricSnapshot[] = [];
    let calls = 0;
    const transport: MachineMetricsTransport = {
      report: async (snapshot) => {
        calls += 1;
        if (calls === 1) throw new Error("rate limited");
        reports.push(snapshot);
      },
    };
    const sampler = start(transport);
    sampler.setAvailable(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    sampler.close();
    expect(calls).toBe(2);
    expect(reports).toHaveLength(1);
  });

  test("an invalid snapshot is dropped silently and never sent", async () => {
    const { transport, reports } = fakeTransport();
    const sampler = start(transport, {
      // coresTotal -1 violates the contract; the sampler must not send it.
      cpu: () => ({
        available: true,
        perCorePercent: [],
        coresTotal: -1,
        coresTruncated: false,
      }),
    });
    sampler.setAvailable(true);
    await sampler.idle();
    sampler.close();
    expect(reports).toEqual([]);
  });

  test("a collector past the tick deadline is abandoned for that tick, with no unhandled rejection", async () => {
    vi.useFakeTimers();
    const { transport, reports } = fakeTransport();
    const stuck = Promise.withResolvers<MachineMetricGpu>();
    const sampler = start(transport, { gpu: () => stuck.promise }, { tickDeadlineMs: 1_000 });
    sampler.setAvailable(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await sampler.idle();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.gpu).toEqual({ available: false });
    expect(reports[0]?.cpu).toEqual(cpu);

    // The abandoned collector settles late (here: rejects); nothing may surface.
    stuck.reject(new Error("too late"));
    await vi.advanceTimersByTimeAsync(0);
    sampler.close();
  });

  test("overlapping ticks are skipped, never queued", async () => {
    vi.useFakeTimers();
    const { transport, reports } = fakeTransport();
    const gate = Promise.withResolvers<MachineMetricGpu>();
    const gpuCollector = vi.fn(() => gate.promise);
    const sampler = start(transport, { gpu: gpuCollector }, { tickDeadlineMs: 60_000 });
    sampler.setAvailable(true);
    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(gpuCollector).toHaveBeenCalledTimes(1);
    gate.resolve(gpu);
    await sampler.idle();
    expect(reports).toHaveLength(1);
    sampler.close();
  });

  test("close aborts a tick in progress and sends nothing for it", async () => {
    vi.useFakeTimers();
    const { transport, reports } = fakeTransport();
    const gate = Promise.withResolvers<MachineMetricGpu>();
    let seenSignal: AbortSignal | undefined;
    const sampler = start(transport, {
      gpu: (signal) => {
        seenSignal = signal;
        return gate.promise;
      },
    });
    sampler.setAvailable(true);
    await vi.advanceTimersByTimeAsync(0);
    sampler.close();
    expect(seenSignal?.aborted).toBe(true);
    gate.resolve(gpu);
    await vi.advanceTimersByTimeAsync(0);
    await sampler.idle().catch(() => undefined);
    expect(reports).toEqual([]);
  });
});
