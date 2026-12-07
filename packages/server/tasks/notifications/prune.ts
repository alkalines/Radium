import { defineTask } from "nitro/task";

import { pruneNotifications } from "observability/notifications/retention";
import { getPorts } from "platform/ports";

/**
 * Task `notifications:prune`. Scheduled hourly in `nitro.config.ts`; deletes notifications older
 * than seven days.
 */
export default defineTask({
  meta: { description: "Prune notifications older than seven days" },
  async run() {
    const { db } = await getPorts();
    return { result: { notifications: await pruneNotifications(db) } };
  },
});
