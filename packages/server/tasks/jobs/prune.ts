import { defineTask } from "nitro/task";

import { pruneJobs } from "../../src/jobs/prune";
import { getPorts } from "../../src/ports";

/**
 * Task `jobs:prune` (the file path is the name). Scheduled in `nitro.config.ts`; deletes `done`
 * jobs older than 7 days and `dead` jobs older than 30 days.
 */
export default defineTask({
  meta: { description: "Delete finished jobs past their retention window" },
  async run() {
    const { db } = await getPorts();
    return { result: await pruneJobs(db) };
  },
});
