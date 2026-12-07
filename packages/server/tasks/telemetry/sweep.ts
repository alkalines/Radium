import { defineTask } from "nitro/task";

import { wakeJobRunners } from "platform/jobs/enqueue";
import { getPorts } from "platform/ports";
import { enqueueGcForAllWorkspaces } from "observability/telemetry/gc";

/**
 * Task `telemetry:sweep`. Scheduled daily in `nitro.config.ts`; queues a garbage collection for
 * every workspace that holds telemetry blobs, the safety net for deletions that cascade without
 * enqueueing one (account deletion).
 */
export default defineTask({
  meta: { description: "Queue telemetry garbage collection for every workspace" },
  async run() {
    const { db, bus } = await getPorts();
    const queued = await enqueueGcForAllWorkspaces(db);
    if (queued > 0) await wakeJobRunners(bus);
    return { result: { queued } };
  },
});
