import { defineTask } from "nitro/task";

import { sweepFiles } from "../../src/files/sweep";
import { getPorts } from "../../src/ports";

/**
 * Task `files:sweep`. Scheduled in `nitro.config.ts`; deletes files no chat references once they
 * are older than 24 h (pending uploads, files of deleted chats) together with their blobs.
 */
export default defineTask({
  meta: { description: "Delete unreferenced files and their blobs" },
  async run() {
    const { db, blobs } = await getPorts();
    return { result: await sweepFiles({ db, blobs }) };
  },
});
