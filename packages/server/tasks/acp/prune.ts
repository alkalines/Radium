import { defineTask } from "nitro/task";

import { pruneAcp } from "agent-runtime/acp/retention";
import { getPorts } from "platform/ports";

/**
 * Task `acp:prune`. Scheduled every five minutes in `nitro.config.ts`; deletes finished ACP
 * command receipts, expires commands no Worker claimed and prunes resolved interactions.
 */
export default defineTask({
  meta: { description: "Prune ACP commands and interactions" },
  async run() {
    const { db } = await getPorts();
    return { result: await pruneAcp(db) };
  },
});
