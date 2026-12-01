import { defineTask } from "nitro/task";

import { getServices } from "../../src/http/services";
import { runLimitsPoll } from "../../src/limits/poll";

/**
 * Task `limits:poll`. Scheduled every minute in `nitro.config.ts`: recomputes budget meters that
 * are pending or rolled over, then polls the credentials whose `next_poll_at` is due. Concurrent
 * runs (several instances) claim disjoint rows.
 */
export default defineTask({
  meta: { description: "Poll provider usage limits and recompute credential budgets" },
  async run() {
    const { ports, secrets, env } = await getServices();
    return { result: await runLimitsPoll({ db: ports.db, kv: ports.kv, secrets, env }) };
  },
});
