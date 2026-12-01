import { defineTask } from "nitro/task";

import { getPorts } from "../../src/ports";
import { pruneExpiredSessions } from "../../src/subscriptions/chatgpt-session";

/**
 * Task `subscriptions:prune`. Scheduled in `nitro.config.ts`; deletes ChatGPT login sessions past
 * their expiry (expired sessions already read as absent).
 */
export default defineTask({
  meta: { description: "Delete expired subscription login sessions" },
  async run() {
    const { db } = await getPorts();
    return { result: { sessions: await pruneExpiredSessions(db) } };
  },
});
