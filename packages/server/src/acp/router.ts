import { router } from "platform/trpc/init";
import { acpAgentMachineProcedures, acpAgentProcedures } from "./agents";
import { acpAgentSessionMachineProcedures, acpAgentSessionProcedures } from "./agent-sessions";
import { acpCommandMachineProcedures, acpCommandProcedures } from "./commands";
import { acpInteractionMachineProcedures, acpInteractionProcedures } from "./interactions";
import { acpLifecycleMachineProcedures } from "./lifecycle";
import { acpSessionProcedures, acpStreamMachineProcedures } from "./sessions";

/**
 * ACP for browsers (`acp.*`): agent definitions and reports (owner), Sessions, commands,
 * interactions, the frame stream and the agent session index.
 */
export const acpRouter = router({
  ...acpAgentProcedures,
  ...acpSessionProcedures,
  ...acpCommandProcedures,
  ...acpInteractionProcedures,
  ...acpAgentSessionProcedures,
});

/** ACP for the Worker (`worker.acp.*`), authenticated by its access token. */
export const workerAcpRouter = router({
  ...acpAgentMachineProcedures,
  ...acpStreamMachineProcedures,
  ...acpCommandMachineProcedures,
  ...acpInteractionMachineProcedures,
  ...acpLifecycleMachineProcedures,
  ...acpAgentSessionMachineProcedures,
});
