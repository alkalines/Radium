import { chatKeyProcedures } from "../chats/keys";
import { router } from "platform/trpc/init";
import { accountProcedures } from "platform/e2ee/account";
import { directoryProcedures } from "platform/e2ee/directory";
import { inviteProcedures } from "platform/e2ee/invites";
import { workerKeyProcedures } from "../workers/keys";
import { workspaceKeyProcedures } from "platform/e2ee/workspace-keys";

/**
 * Account and workspace key records (docs/E2EE/). One flat router, procedure names as in the
 * Convex `e2ee` module, so clients map one to one.
 */
export const e2eeRouter = router({
  ...accountProcedures,
  ...directoryProcedures,
  ...workspaceKeyProcedures,
  ...inviteProcedures,
  ...chatKeyProcedures,
  ...workerKeyProcedures,
});
