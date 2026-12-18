import {
  SKILL_SETTINGS_PERMISSION_MS,
  settingsSkillCatalogSchema,
  settingsSkillOperationSchema,
  type SealedSkillSettings,
} from "contracts/worker/tasks";
import { fromBase64Url, skillSettingsStatement } from "radium-crypto";
import type { TaskTrust } from "../tasks";
import { installSkill } from "./install";
import { skillBase } from "./paths";
import { discoverHostSkills } from "./read";
import { listTrash, moveSkill } from "./trash";

/** Verify before touching the filesystem. Claim the signed id before starting any side effect. */
export async function executeSkillSettings(
  request: SealedSkillSettings,
  trust: Pick<TaskTrust, "workerId" | "workspaceId" | "verifyUser" | "claimOnce">,
) {
  const expiresAt = request.issuedAt + SKILL_SETTINGS_PERMISSION_MS;
  if (
    request.workspaceId !== trust.workspaceId ||
    request.workerId !== trust.workerId ||
    request.issuedAt > Date.now() + 5000 ||
    expiresAt <= Date.now()
  )
    throw new Error("INVALID_PERMISSION");
  const signer = await trust.verifyUser({
    signerKeyId: request.signerKeyId,
    signature: fromBase64Url(request.signature),
    message: skillSettingsStatement(request),
  });
  if (signer?.role !== "owner") throw new Error("INVALID_PERMISSION");
  const operation = settingsSkillOperationSchema.parse(JSON.parse(request.input));
  if (
    Date.now() >= expiresAt ||
    !(await trust.claimOnce(`skill-settings:${request.requestId}`, expiresAt))
  )
    throw new Error("PERMISSION_USED");
  if (operation.tool === "install_skill") {
    if (!request.installArgs) throw new Error("INVALID_OPERATION");
    return installSkill(operation, request.installArgs, request.directory);
  }
  if (request.installArgs) throw new Error("INVALID_OPERATION");
  const base = await skillBase(operation.scope, request.directory);
  if (operation.tool !== "discover_skills") return moveSkill(base, operation);
  const [skills, trash] = await Promise.all([
    discoverHostSkills(base, operation.scope),
    listTrash(base, operation.scope),
  ]);
  return settingsSkillCatalogSchema.parse({ skills, trash });
}
