import { defineTask } from "nitro/task";

import { getPorts } from "../../src/ports";
import { pruneEnrollments } from "../../src/workers/identity";
import { pruneWorkerPairings } from "../../src/workers/keys";
import { pruneWorkerTasks } from "../../src/workers/tasks";

/**
 * Task `workers:prune`. Scheduled every five minutes in `nitro.config.ts`; deletes terminal Worker
 * tasks five minutes after they finished (durable receipts stay), setup codes that expired unused
 * and pairing secrets past their retention.
 */
export default defineTask({
  meta: { description: "Delete finished Worker tasks, expired setup codes and pairings" },
  async run() {
    const { db } = await getPorts();
    const [tasks, enrollments, pairings] = await Promise.all([
      pruneWorkerTasks(db),
      pruneEnrollments(db),
      pruneWorkerPairings(db),
    ]);
    return { result: { tasks, enrollments, pairings } };
  },
});
