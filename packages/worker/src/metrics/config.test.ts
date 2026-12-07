import { describe, expect, test } from "vitest";
import {
  WORKER_MACHINE_METRICS_INTERVAL_MS,
  WORKER_MACHINE_METRICS_MIN_INTERVAL_MS,
} from "contracts/worker/metrics";
import { resolveMachineMetricsIntervalMs } from "./config.js";

describe("resolveMachineMetricsIntervalMs", () => {
  test("unset or empty falls back to the default cadence", () => {
    expect(resolveMachineMetricsIntervalMs({})).toBe(WORKER_MACHINE_METRICS_INTERVAL_MS);
    expect(resolveMachineMetricsIntervalMs({ RADIUM_WORKER_METRICS_INTERVAL_MS: "  " })).toBe(
      WORKER_MACHINE_METRICS_INTERVAL_MS,
    );
  });

  test("invalid or non-positive values fall back instead of throwing", () => {
    for (const value of ["abc", "0", "-5000", "NaN", "Infinity"]) {
      expect(
        resolveMachineMetricsIntervalMs({ RADIUM_WORKER_METRICS_INTERVAL_MS: value }),
        value,
      ).toBe(WORKER_MACHINE_METRICS_INTERVAL_MS);
    }
  });

  test("values below the floor are clamped up to the floor", () => {
    expect(resolveMachineMetricsIntervalMs({ RADIUM_WORKER_METRICS_INTERVAL_MS: "5000" })).toBe(
      WORKER_MACHINE_METRICS_MIN_INTERVAL_MS,
    );
    expect(resolveMachineMetricsIntervalMs({ RADIUM_WORKER_METRICS_INTERVAL_MS: "9999" })).toBe(
      WORKER_MACHINE_METRICS_MIN_INTERVAL_MS,
    );
  });

  test("valid values at or above the floor are honoured", () => {
    expect(resolveMachineMetricsIntervalMs({ RADIUM_WORKER_METRICS_INTERVAL_MS: "60000" })).toBe(
      60_000,
    );
    expect(resolveMachineMetricsIntervalMs({ RADIUM_WORKER_METRICS_INTERVAL_MS: " 30000 " })).toBe(
      30_000,
    );
    expect(resolveMachineMetricsIntervalMs({ RADIUM_WORKER_METRICS_INTERVAL_MS: "10000" })).toBe(
      WORKER_MACHINE_METRICS_MIN_INTERVAL_MS,
    );
  });
});
