import { TRPCError } from "@trpc/server";
import { MAX_PROJECTS_PER_WORKSPACE, projectSummarySchema } from "contracts/projects/project";
import { tileColorSchema } from "contracts/workspaces/appearance";
import { sealedNameSchema } from "contracts/workspaces/names";
import { and, asc, count, eq, exists } from "drizzle-orm";
import { z } from "zod";

import { newId } from "../db/id";
import { projects } from "../db/schema/projects";
import { workspaces } from "../db/schema/workspaces";
import { invalidate } from "../live/invalidations";
import { router } from "../trpc/init";
import { type WorkspaceContext, workspaceAudience } from "../workspaces/access";
import {
  sealedNameIs,
  sealedNameOutput,
  staleNameError,
  storedSealedName,
} from "../workspaces/names";
import { workspaceProcedure } from "../workspaces/procedures";
import type { Kv } from "../ports/kv";
import type { Database } from "../ports/types";
import { canManageProject } from "./policy";

const projectInput = z.object({ project: z.string().min(1).max(64) });

/**
 * Everyone with access sees a change to a workspace's Projects, so the list query of that
 * workspace is invalidated for all of them.
 */
async function invalidateProjects(ctx: { db: Database; kv: Kv; workspace: WorkspaceContext }) {
  await invalidate(ctx.kv, await workspaceAudience(ctx.db, ctx.workspace), [
    { path: ["projects", "list"], input: { workspace: ctx.workspace.id } },
  ]);
}

/**
 * Loads a Project of the already-authorized workspace and requires the caller to manage it.
 * Missing Projects and Projects of other workspaces are both `NOT_FOUND`.
 */
async function requireManageableProject(
  ctx: { db: Database; workspace: WorkspaceContext; identity: { id: string } },
  projectId: string,
) {
  const [project] = await ctx.db
    .select({ userId: projects.userId })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, ctx.workspace.id)));
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found." });
  if (!canManageProject(project, ctx.workspace, ctx.identity.id)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only the Project creator or workspace owner can change this Project.",
    });
  }
}

/**
 * Projects group chats inside a workspace. Any owner or member lists and creates them; the
 * creator and the workspace owner manage them. Every procedure takes `workspace` (the client
 * always knows it), so one joined read authorizes the call before the Project is touched.
 */
export const projectsRouter = router({
  /** A workspace's Projects, oldest first. */
  list: workspaceProcedure.output(z.array(projectSummarySchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        id: projects.id,
        userId: projects.userId,
        createdAt: projects.createdAt,
        color: projects.color,
        nameBox: projects.nameBox,
        nameKeyId: projects.nameKeyId,
        nameEpoch: projects.nameEpoch,
      })
      .from(projects)
      .where(eq(projects.workspaceId, ctx.workspace.id))
      .orderBy(asc(projects.createdAt), asc(projects.id))
      .limit(MAX_PROJECTS_PER_WORKSPACE);

    return rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.getTime(),
      color: row.color,
      sealedName: sealedNameOutput(row),
      canManage: canManageProject(row, ctx.workspace, ctx.identity.id),
    }));
  }),

  /**
   * Creates a Project owned by the caller with the default name; clients then seal its name
   * (`setName`). The workspace row is locked while counting so concurrent creates cannot pass the
   * cap together.
   */
  create: workspaceProcedure
    .input(z.object({ color: tileColorSchema.optional() }))
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const id = newId();
      await ctx.db.transaction(async (tx) => {
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, ctx.workspace.id))
          .for("update");
        const [{ existing } = { existing: 0 }] = await tx
          .select({ existing: count() })
          .from(projects)
          .where(eq(projects.workspaceId, ctx.workspace.id));
        if (existing >= MAX_PROJECTS_PER_WORKSPACE) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Project limit reached." });
        }
        await tx.insert(projects).values({
          id,
          workspaceId: ctx.workspace.id,
          userId: ctx.identity.id,
          color: input.color ?? null,
        });
      });

      await invalidateProjects(ctx);
      return { id };
    }),

  /** Sets the tile color. Creator or workspace owner. */
  setColor: workspaceProcedure
    .input(projectInput.extend({ color: tileColorSchema }))
    .mutation(async ({ ctx, input }) => {
      await requireManageableProject(ctx, input.project);
      await ctx.db
        .update(projects)
        .set({ color: input.color })
        .where(and(eq(projects.id, input.project), eq(projects.workspaceId, ctx.workspace.id)));
      await invalidateProjects(ctx);
    }),

  /**
   * Replaces the sealed name and icon. Creator or workspace owner. A compare-and-set against
   * `expected` (the sealed name the client opened, `null` for the default), only while the
   * workspace is still on the epoch the name is sealed to.
   */
  setName: workspaceProcedure
    .input(projectInput.extend({ name: sealedNameSchema, expected: sealedNameSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      await requireManageableProject(ctx, input.project);
      const stored = await storedSealedName(ctx.db, ctx.workspace, input.name);
      const currentEpoch = ctx.db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.id, ctx.workspace.id), eq(workspaces.keyEpoch, stored.nameEpoch)));

      const updated = await ctx.db
        .update(projects)
        .set(stored)
        .where(
          and(
            eq(projects.id, input.project),
            eq(projects.workspaceId, ctx.workspace.id),
            sealedNameIs(projects, input.expected),
            exists(currentEpoch),
          ),
        )
        .returning({ id: projects.id });
      if (updated.length === 0) throw staleNameError();

      await invalidateProjects(ctx);
    }),

  /**
   * Deletes a Project. Creator or workspace owner. Chats are never deleted with it: their
   * reference is cleared by the foreign key (T6.1).
   */
  remove: workspaceProcedure.input(projectInput).mutation(async ({ ctx, input }) => {
    await requireManageableProject(ctx, input.project);
    await ctx.db
      .delete(projects)
      .where(and(eq(projects.id, input.project), eq(projects.workspaceId, ctx.workspace.id)));
    await invalidateProjects(ctx);
  }),
});
