import { defineTask } from "nitro/task";

import { announceChatChange, chatAudience } from "../../src/chats/audience";
import { reapGenerations } from "../../src/chats/generation";
import { getPorts } from "../../src/ports";

/**
 * Task `chats:reap`. Scheduled every minute in `nitro.config.ts`; marks chats whose generation
 * died with its process (crash, redeploy) `interrupted` instead of leaving them streaming, and
 * tells their readers to refetch.
 */
export default defineTask({
  meta: { description: "Mark chats whose generation process died as interrupted" },
  async run() {
    const { db, kv } = await getPorts();
    const reaped = await reapGenerations(db, kv);
    for (const chat of reaped) {
      await announceChatChange(kv, await chatAudience(db, chat, chat.workspace), {
        id: chat.id,
        workspaceId: chat.workspace.id,
      });
    }
    return { result: { reaped: reaped.length } };
  },
});
