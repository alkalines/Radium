import { chatKeyProcedures } from "../chats/keys";
import { router } from "../trpc/init";
import { accountProcedures } from "./account";
import { directoryProcedures } from "./directory";
import { inviteProcedures } from "./invites";
import { workerKeyProcedures } from "../workers/keys";
import { workspaceKeyProcedures } from "./workspace-keys";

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
