import { defineTask } from "nitro/task";

import { pruneLimitEvents } from "../../src/limits/events";
import { getPorts } from "../../src/ports";

/** Task `limits:prune`. Scheduled in `nitro.config.ts`; deletes limit events older than 30 days. */
export default defineTask({
  meta: { description: "Delete limit events past their retention window" },
  async run() {
    const { db } = await getPorts();
    return { result: { events: await pruneLimitEvents(db) } };
  },
});
