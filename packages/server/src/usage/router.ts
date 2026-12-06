import { agentUsageProcedures } from "agent-runtime/usage/router";
import { usageActivityProcedures } from "observability/usage/router";

import { router } from "platform/trpc/init";

/**
 * Browser usage reads (`usage.*`), host assembly: the agent-runtime package owns `chatCost` and
 * `localSyncs` (ACP/local usage facts over its tables and machine procedures); the observability
 * package owns the owner-only Activity reads. Procedure names and shapes are unchanged from the
 * pre-extraction router.
 */
export const usageRouter = router({
  ...agentUsageProcedures,
  ...usageActivityProcedures,
});
