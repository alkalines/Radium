import {
  WORKER_MACHINE_METRICS_INTERVAL_MS,
  WORKER_MACHINE_METRICS_MIN_INTERVAL_MS,
} from "contracts/worker/metrics";

/** Environment variable selecting the local machine-metrics sampling cadence. */
export const WORKER_MACHINE_METRICS_INTERVAL_ENV = "RADIUM_WORKER_METRICS_INTERVAL_MS";

/**
 * Resolve the sampling interval once at Worker startup from `RADIUM_WORKER_METRICS_INTERVAL_MS`;
 * the sampler itself stays environment-free and receives the resolved value.
 *
 * Metrics are advisory and emit-only, so a bad value must never kill the Worker: unset, empty,
 * non-numeric or non-positive values fall back to {@link WORKER_MACHINE_METRICS_INTERVAL_MS}, and
 * any positive value below {@link WORKER_MACHINE_METRICS_MIN_INTERVAL_MS} is clamped up to that
 * floor (the server-side rate bound is the real guardrail against flooding).
 */
export function resolveMachineMetricsIntervalMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[WORKER_MACHINE_METRICS_INTERVAL_ENV]?.trim();
  if (!raw) return WORKER_MACHINE_METRICS_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return WORKER_MACHINE_METRICS_INTERVAL_MS;
  return Math.max(Math.floor(parsed), WORKER_MACHINE_METRICS_MIN_INTERVAL_MS);
}
