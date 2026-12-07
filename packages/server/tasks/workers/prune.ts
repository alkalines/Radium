import { defineTask } from "nitro/task";

import { getPorts } from "platform/ports";
import { pruneEnrollments } from "agent-runtime/workers/identity";
import { pruneWorkerPairings } from "agent-runtime/workers/keys";
import { pruneLocalAi } from "agent-runtime/workers/local-ai";
import { pruneWorkerTasks } from "agent-runtime/workers/tasks";

/**
 * Task `workers:prune`. Scheduled every five minutes in `nitro.config.ts`; deletes terminal Worker
 * tasks five minutes after they finished (durable receipts stay), setup codes that expired unused,
 * pairing secrets past their retention, and finished/expired local-AI commands past theirs.
 */
export default defineTask({
  meta: {
    description: "Delete finished Worker tasks, setup codes, pairings and local-AI commands",
  },
  async run() {
    const { db } = await getPorts();
    const [tasks, enrollments, pairings, localAi] = await Promise.all([
      pruneWorkerTasks(db),
      pruneEnrollments(db),
      pruneWorkerPairings(db),
      pruneLocalAi(db),
    ]);
    return { result: { tasks, enrollments, pairings, localAi } };
  },
});
