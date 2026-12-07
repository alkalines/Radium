import { chatKeyProcedures } from "chatroom/chats/keys";
import { router } from "platform/trpc/init";
import { accountProcedures } from "platform/e2ee/account";
import { directoryProcedures } from "platform/e2ee/directory";
import { inviteProcedures } from "platform/e2ee/invites";
import { workerKeyProcedures } from "agent-runtime/workers/keys";
import { workspaceKeyProcedures } from "platform/e2ee/workspace-keys";

/**
 * Account and workspace key records (docs/E2EE/). One flat router, procedure names as in the
 * Convex `e2ee` module, so clients map one to one. The chat-key procedures are the chatroom
 * package's (`chatroom/chats/keys`) and the Worker-key procedures the agent-runtime package's
 * (`agent-runtime/workers/keys`); this host assembly keeps the flat `e2ee.*` namespace.
 */
export const e2eeRouter = router({
  ...accountProcedures,
  ...directoryProcedures,
  ...workspaceKeyProcedures,
  ...inviteProcedures,
  ...chatKeyProcedures,
  ...workerKeyProcedures,
});
