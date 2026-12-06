import { defineTask } from "nitro/task";

import { wakeJobRunners } from "platform/jobs/enqueue";
import { getPorts } from "platform/ports";
import { pruneExpired } from "observability/telemetry/retention";

/**
 * Task `telemetry:prune`. Scheduled hourly in `nitro.config.ts`; applies every workspace's
 * telemetry retention and queues the garbage collection of the blobs and nodes it freed.
 */
export default defineTask({
  meta: { description: "Delete telemetry past each workspace's retention" },
  async run() {
    const { db, bus } = await getPorts();
    const result = await pruneExpired(db);
    if (result.workspaces.length > 0) await wakeJobRunners(bus);
    return { result };
  },
});
