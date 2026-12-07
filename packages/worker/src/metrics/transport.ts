import type { MachineMetricSnapshot } from "contracts/worker/metrics";
import type { ServerClient } from "../client.js";

/**
 * The server boundary machine metrics need: one emit-only report (`worker.machineMetrics.report`).
 * There is deliberately nothing else here — no read, no control, and no downlink notice exists
 * for metrics.
 */
export interface MachineMetricsTransport {
  report(snapshot: MachineMetricSnapshot): Promise<unknown>;
}

/** {@link MachineMetricsTransport} over the control client (`worker.machineMetrics.report`). */
export function serverMachineMetricsTransport(client: ServerClient): MachineMetricsTransport {
  return {
    report: (snapshot) => client.worker.machineMetrics.report.mutate(snapshot),
  };
}
