import { defineTask } from "nitro/task";

import { pruneExpiredInvites } from "../../src/e2ee/invites";
import { getPorts } from "../../src/ports";

/**
 * Task `e2ee:prune`. Scheduled hourly in `nitro.config.ts`; deletes expired invites (reads already
 * ignore them).
 */
export default defineTask({
  meta: { description: "Delete expired workspace invites" },
  async run() {
    const { db } = await getPorts();
    return { result: { invites: await pruneExpiredInvites(db) } };
  },
});
