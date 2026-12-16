import { defineTask } from "nitro/task";

import { getServices } from "../../src/http/services";

export default defineTask({
  meta: { description: "Sync due provider model listings" },
  async run() {
    return { result: await (await getServices()).gateway.runModelSync() };
  },
});
