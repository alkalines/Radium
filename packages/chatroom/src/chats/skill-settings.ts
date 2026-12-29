import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import {
  skillNameSchema,
  skillSettingsPermissionSchema,
  settingsSkillOperationSchema,
  type SkillSettingsPermission,
  type SettingsSkillCatalog,
  type WorkerSkillResult,
} from "contracts/worker/tasks";
import { newId } from "platform/db/id";
import { workspaceSkillStates as states } from "platform/db/schema/skills";
import type { Database } from "platform/ports/types";
import type { Kv } from "platform/ports/kv";
import type { Bus } from "platform/ports/bus";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure, workspaceProcedure } from "platform/workspaces/procedures";
import { systemSkills } from "../skills/built-in";
import { skillDisabled, skillStates, systemCatalog } from "./skills";

type Dispatch = (
  deps: { db: Database; kv: Kv; bus: Bus },
  userId: string,
  permission: SkillSettingsPermission,
) => Promise<SettingsSkillCatalog | WorkerSkillResult>;

/** Reject invalid batches before any Worker receives work. Approval verification remains Worker-side. */
function operationFor(workspaceId: string, permission: SkillSettingsPermission) {
  if (permission.workspaceId !== workspaceId) throw new TRPCError({ code: "FORBIDDEN" });
  try {
    return settingsSkillOperationSchema.parse(JSON.parse(permission.input));
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid skill operation." });
  }
}

/** Only workspace state and system metadata are visible without an owner-signed discovery. */
export function createSkillRouter(dispatch: Dispatch) {
  return router({
    list: workspaceProcedure.query(async ({ ctx }) => {
      const rows = await skillStates(ctx.db, ctx.workspace.id);
      return {
        system: systemCatalog(systemSkills).map(({ name, description }) => ({ name, description })),
        disabled: rows
          .filter(
            (row) => !row.enabled && (ctx.workspace.role === "owner" || row.workerId === null),
          )
          .map(({ name, scope, workerId }) => ({ name, scope, workerId })),
      };
    }),
    discover: ownedWorkspaceProcedure
      .input(z.object({ permission: skillSettingsPermissionSchema }))
      .mutation(async ({ ctx, input }) => {
        const { permission } = input;
        const operation = operationFor(ctx.workspace.id, permission);
        if (operation.tool !== "discover_skills") throw new TRPCError({ code: "BAD_REQUEST" });
        const result = await dispatch(ctx, ctx.identity.id, permission).catch(() => null);
        if (!result || !("trash" in result))
          throw new TRPCError({ code: "BAD_REQUEST", message: "Worker discovery unavailable." });
        const rows = await skillStates(ctx.db, ctx.workspace.id);
        return {
          skills: result.skills
            .filter((entry) => entry.scope === operation.scope)
            .map((entry) => ({
              name: entry.name,
              scope: entry.scope,
              sourceId: entry.sourceId,
              description: entry.description,
              enabled: !skillDisabled(entry, rows, permission.workerId),
            })),
          trash: result.trash.filter((entry) => entry.scope === operation.scope),
        };
      }),
    setEnabled: ownedWorkspaceProcedure
      .input(
        z.object({
          name: skillNameSchema,
          scope: z.enum(["project", "user", "system"]),
          enabled: z.boolean(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const workspaceId = ctx.workspace.id;
        const { scope, name, enabled } = input;
        if (enabled) {
          await ctx.db
            .delete(states)
            .where(
              and(
                eq(states.workspaceId, workspaceId),
                eq(states.scope, scope),
                eq(states.name, name),
                isNull(states.workerId),
              ),
            );
        } else {
          await ctx.db
            .insert(states)
            .values({
              id: newId(),
              workspaceId,
              name,
              scope,
              enabled,
              updatedByUserId: ctx.identity.id,
            })
            .onConflictDoNothing();
        }
        return { enabled };
      }),
    applyChanges: ownedWorkspaceProcedure
      .input(z.object({ permissions: z.array(skillSettingsPermissionSchema).min(1).max(100) }))
      .mutation(async ({ ctx, input }) => {
        const { permissions } = input;
        const targets = new Set<string>();
        for (const permission of permissions) {
          const operation = operationFor(ctx.workspace.id, permission);
          if (
            operation.tool === "discover_skills" ||
            targets.has(permission.workerId) ||
            (permissions.length > 1 &&
              (operation.tool !== "install_skill" || permission.input !== permissions[0]?.input))
          ) {
            throw new TRPCError({ code: "BAD_REQUEST" });
          }
          targets.add(permission.workerId);
        }
        return Promise.all(
          permissions.map(async (permission) => {
            const { workerId } = permission;
            try {
              const result = await dispatch(ctx, ctx.identity.id, permission);
              if ("ok" in result) {
                if (!result.ok) return { workerId, ok: false, code: result.code };
                return {
                  workerId,
                  ok: true,
                  names: result.tool === "install_skill" ? result.names : [],
                };
              }
            } catch (error) {
              if (error instanceof Error && error.message === "WORKER_OFFLINE")
                return { workerId, ok: false, code: "WORKER_OFFLINE" };
            }
            return { workerId, ok: false, code: "SKILL_OUTCOME_UNKNOWN" };
          }),
        );
      }),
  });
}
