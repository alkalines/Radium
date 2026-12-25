import {
  sealedSkillSettingsSchema,
  settingsSkillOperationSchema,
  skillInstallArgs,
  skillSettingsAad,
  settingsSkillCatalogSchema,
  workerSkillResultSchema,
  SKILL_SETTINGS_PERMISSION_MS,
  WORKER_SEALED_RESULT_BYTES,
  WORKER_SKILL_TIMEOUT_MS,
  type SealedSkillSettings,
} from "contracts/worker/tasks";
import { buildAad, openRequestSender, openSym, pad, utf8, toBase64Url } from "radium-crypto";
import { boxField } from "contracts/e2ee/keys";
import { and, asc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { projects } from "platform/db/schema/projects";
import { projectFolders } from "platform/db/schema/workers";
import type { Database } from "platform/ports/types";
import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import { workerSkillTasks as tasks } from "../db/schema/workers";
import { workerProcedure } from "./procedures";
import { certifiedWorkerKeys } from "./keys";
import { requireActiveWorker } from "./selection";
import { notifyWorkers } from "./downlink";
import { lastSeen } from "./presence";
import { taskChannel, waitForWorkerResult } from "./tasks";

/** Supply only canonical arguments derived from the owner's exact signed operation. Caller clears the response key. */
export async function sealSkillSettings(
  request: Omit<SealedSkillSettings, "installArgs">,
  publicKey: Uint8Array,
) {
  const operation = settingsSkillOperationSchema.parse(JSON.parse(request.input));
  const plaintext = sealedSkillSettingsSchema.parse({
    ...request,
    installArgs: operation.tool === "install_skill" ? skillInstallArgs(operation) : undefined,
  });
  const sender = await openRequestSender(publicKey);
  try {
    const sealed = await sender.seal(
      pad(utf8(JSON.stringify(plaintext)), "content"),
      buildAad(skillSettingsAad({ ...request, field: "request" })),
    );
    return { request: sealed, encapsulated: sender.encapsulated, responseKey: sender.responseKey };
  } catch (error) {
    sender.responseKey.fill(0);
    throw error;
  }
}

type SettingsDeps = { db: Database; bus: Bus; kv: Kv };

/** Re-resolve owner and target; project settings never fall back to the temp directory. */
async function settingsTarget(
  db: Database,
  userId: string,
  request: SealedSkillSettings,
  scope: "project" | "user",
) {
  const workspace = await loadWorkspaceAccess(db, { workspace: request.workspaceId, userId });
  if (workspace?.role !== "owner") throw new Error("SKILL_ACCESS_DENIED");
  const worker = await requireActiveWorker(db, workspace.id, request.workerId);
  if (scope === "project") {
    const [folder] = await db
      .select({ directory: projectFolders.directory })
      .from(projectFolders)
      .innerJoin(projects, eq(projectFolders.projectId, projects.id))
      .where(
        and(
          eq(projects.workspaceId, workspace.id),
          eq(projectFolders.workerId, worker.id),
          eq(projectFolders.directory, request.directory),
        ),
      )
      .limit(1);
    if (!folder) throw new Error("SKILL_TARGET_INVALID");
  } else if (worker.tempDirectory !== request.directory) throw new Error("SKILL_TARGET_INVALID");
  const keys = await certifiedWorkerKeys(db, workspace, worker.id);
  if (!keys) throw new Error("SKILL_TARGET_INVALID");
  return keys;
}

/** No transcript or chat key. The response key exists only for the lifetime of this call. */
export async function dispatchSkillSettings(
  deps: SettingsDeps,
  userId: string,
  request: Omit<SealedSkillSettings, "installArgs">,
) {
  const operation = settingsSkillOperationSchema.parse(JSON.parse(request.input));
  const { workspaceId, workerId, requestId } = request;
  const keys = await settingsTarget(deps.db, userId, request, operation.scope);
  if (!(await lastSeen(deps.kv, [workerId])).has(workerId)) throw new Error("WORKER_OFFLINE");
  const expiresAt = new Date(request.issuedAt + SKILL_SETTINGS_PERMISSION_MS);
  if (expiresAt.getTime() <= Date.now() || request.issuedAt > Date.now() + 5000)
    throw new Error("INVALID_PERMISSION");
  const sealed = await sealSkillSettings(request, keys.encryptionPublicKey);
  try {
    const id = newId();
    await deps.db.insert(tasks).values({
      id,
      workspaceId,
      workerId,
      requestId,
      userId,
      keyId: keys.keyId,
      request: toBuffer(sealed.request),
      encapsulated: toBuffer(sealed.encapsulated),
      expiresAt,
    });
    await notifyWorkers(deps.kv, [workerId], "tasks");
    const deadline = Date.now() + WORKER_SKILL_TIMEOUT_MS[operation.tool] + 5000;
    const outcome = await waitForWorkerResult(deps.bus, id, deadline, async () => {
      const [row] = await deps.db
        .select({ status: tasks.status, result: tasks.sealedResult })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, id),
            eq(tasks.userId, userId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.workerId, workerId),
          ),
        );
      if (!row || (row.status !== "failed" && row.status !== "success")) return null;
      return { ok: row.status === "success", result: row.result };
    });
    if (!outcome?.result) throw new Error("SKILL_OUTCOME_UNKNOWN");
    const current = await settingsTarget(deps.db, userId, request, operation.scope);
    if (current.keyId !== keys.keyId) throw new Error("SKILL_TARGET_INVALID");
    const bytes = await openSym({
      key: sealed.responseKey,
      envelope: outcome.result,
      aad: skillSettingsAad({ ...request, field: "result" }),
    });
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (operation.tool === "discover_skills") return settingsSkillCatalogSchema.parse(value);
    const result = workerSkillResultSchema.parse(value);
    if (result.ok && result.tool !== operation.tool) throw new Error("INVALID_RESULT");
    return result;
  } finally {
    sealed.responseKey.fill(0);
  }
}

const claim = z.object({
  taskId: z.string().min(1).max(64),
  claimId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});

/** Only current enrolled Workers can claim their own waiting tasks. Processing tasks never requeue. */
export const skillTaskProcedures = {
  assigned: workerProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.workerId, ctx.worker.id),
          eq(tasks.workspaceId, ctx.worker.workspaceId),
          eq(tasks.status, "sent"),
          gt(tasks.expiresAt, new Date()),
        ),
      )
      .orderBy(asc(tasks.createdAt))
      .limit(4);
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      requestId: row.requestId,
      settings: true as const,
      encapsulated: toBase64Url(row.encapsulated),
      request: toBase64Url(row.request),
    }));
  }),
  claim: workerProcedure.input(claim).mutation(async ({ ctx, input }) => {
    const [row] = await ctx.db
      .update(tasks)
      .set({ status: "processing", claimId: input.claimId })
      .where(
        and(
          eq(tasks.id, input.taskId),
          eq(tasks.workerId, ctx.worker.id),
          eq(tasks.workspaceId, ctx.worker.workspaceId),
          eq(tasks.userId, ctx.worker.ownerId),
          eq(tasks.status, "sent"),
          gt(tasks.expiresAt, new Date()),
        ),
      )
      .returning({ id: tasks.id });
    return row ? { revision: 1 } : null;
  }),
  complete: workerProcedure
    .input(
      claim.extend({ ok: z.boolean(), result: boxField(WORKER_SEALED_RESULT_BYTES).optional() }),
    )
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .update(tasks)
        .set({
          status: input.ok && input.result ? "success" : "failed",
          sealedResult: input.result ? toBuffer(input.result) : null,
          terminalAt: new Date(),
        })
        .where(
          and(
            eq(tasks.id, input.taskId),
            eq(tasks.workerId, ctx.worker.id),
            eq(tasks.workspaceId, ctx.worker.workspaceId),
            eq(tasks.claimId, input.claimId),
            eq(tasks.status, "processing"),
          ),
        )
        .returning({ id: tasks.id });
      if (!row) return { status: "discarded" as const };
      await ctx.bus.publish(taskChannel(row.id), "done");
      return { status: "completed" as const };
    }),
};
