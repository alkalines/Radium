import { TRPCError } from "@trpc/server";
import { tileColorSchema } from "contracts/workspaces/appearance";
import { sealedNameSchema } from "contracts/workspaces/names";
import { MAX_OWNED_WORKSPACES, workspaceSummarySchema } from "contracts/workspaces/workspace";
import { and, asc, count, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";

import { user } from "../db/schema/auth";
import { chats } from "../db/schema/chats";
import { newId } from "../db/id";
import { workspaceMembers, workspaces } from "../db/schema/workspaces";
import { invalidate } from "../live/invalidations";
import type { Database } from "../ports/types";
import { router } from "../trpc/init";
import { sessionProcedure } from "../trpc/procedures";
import { workspaceAudience } from "./access";
import { memberProcedures } from "./members";
import {
  sealedNameIs,
  sealedNameOutput,
  staleNameError,
  type StoredSealedName,
  storedSealedName,
} from "./names";
import { ownedWorkspaceProcedure, workspaceInput } from "./procedures";
import { settingsProcedures } from "./settings";

/** Workspaces listed per user: every owned one fits, plus memberships up to the same count. */
const MAX_LISTED_WORKSPACES = 2 * MAX_OWNED_WORKSPACES;

const summaryColumns = {
  id: workspaces.id,
  ownerId: workspaces.ownerId,
  createdAt: workspaces.createdAt,
  color: workspaces.color,
  nameBox: workspaces.nameBox,
  nameKeyId: workspaces.nameKeyId,
  nameEpoch: workspaces.nameEpoch,
  keyEpoch: workspaces.keyEpoch,
};

type SummaryRow = StoredSealedName & {
  id: string;
  ownerId: string;
  createdAt: Date;
  color: string | null;
  keyEpoch: number | null;
};

function summarize(row: SummaryRow, userId: string) {
  return {
    id: row.id,
    createdAt: row.createdAt.getTime(),
    color: row.color,
    sealedName: sealedNameOutput(row),
    keyEpoch: row.keyEpoch,
    role: row.ownerId === userId ? ("owner" as const) : ("member" as const),
  };
}

/**
 * Locks the user's row for the rest of the transaction. Serializes decisions over everything a
 * user owns (the workspace cap, "keep one active workspace") that Convex got from OCC.
 */
async function lockUser(tx: Database, userId: string) {
  await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
}

const listKey = { path: ["workspaces", "list"] };

export const workspacesRouter = router({
  /**
   * Active workspaces the caller owns or is an explicit member of, oldest first. One statement:
   * owned ids (owner index) ∪ membership ids (user index), then the active rows among them.
   */
  list: sessionProcedure.output(z.array(workspaceSummarySchema)).query(async ({ ctx }) => {
    const userId = ctx.identity.id;
    const accessible = ctx.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerId, userId))
      .union(
        ctx.db
          .select({ id: workspaceMembers.workspaceId })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.userId, userId)),
      );

    const rows = await ctx.db
      .select(summaryColumns)
      .from(workspaces)
      .where(and(inArray(workspaces.id, accessible), isNull(workspaces.archivedAt)))
      .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
      .limit(MAX_LISTED_WORKSPACES);
    return rows.map((row) => summarize(row, userId));
  }),

  /** Archived workspaces the caller owns, to restore. Members never see archived workspaces. */
  listArchived: sessionProcedure.output(z.array(workspaceSummarySchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select(summaryColumns)
      .from(workspaces)
      .where(and(eq(workspaces.ownerId, ctx.identity.id), isNotNull(workspaces.archivedAt)))
      .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
      .limit(MAX_OWNED_WORKSPACES);
    return rows.map((row) => summarize(row, ctx.identity.id));
  }),

  /**
   * Creates another workspace owned by the caller, with the default name: clients set up its keys
   * and then seal its name (`setName`). At most {@link MAX_OWNED_WORKSPACES}, archived included.
   */
  create: sessionProcedure.output(z.object({ id: z.string() })).mutation(async ({ ctx }) => {
    const id = newId();
    await ctx.db.transaction(async (tx) => {
      await lockUser(tx, ctx.identity.id);
      const [{ owned } = { owned: 0 }] = await tx
        .select({ owned: count() })
        .from(workspaces)
        .where(eq(workspaces.ownerId, ctx.identity.id));
      if (owned >= MAX_OWNED_WORKSPACES) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Workspace limit reached." });
      }
      await tx.insert(workspaces).values({ id, ownerId: ctx.identity.id });
    });

    await invalidate(ctx.kv, [ctx.identity.id], [listKey]);
    return { id };
  }),

  /** Sets the tile color. Owner only. */
  setColor: ownedWorkspaceProcedure
    .input(z.object({ color: tileColorSchema }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .update(workspaces)
        .set({ color: input.color })
        .where(eq(workspaces.id, ctx.workspace.id));
      await invalidate(ctx.kv, await workspaceAudience(ctx.db, ctx.workspace), [listKey]);
    }),

  /**
   * Replaces the sealed name and icon. Owner only. `expected` is the sealed name the client
   * opened (`null` for the default): the write is a compare-and-set, and it also requires the
   * workspace to still be on the epoch the name is sealed to.
   */
  setName: ownedWorkspaceProcedure
    .input(z.object({ name: sealedNameSchema, expected: sealedNameSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      const stored = await storedSealedName(ctx.db, ctx.workspace, input.name);
      const updated = await ctx.db
        .update(workspaces)
        .set(stored)
        .where(
          and(
            eq(workspaces.id, ctx.workspace.id),
            isNull(workspaces.archivedAt),
            eq(workspaces.keyEpoch, stored.nameEpoch),
            sealedNameIs(workspaces, input.expected),
          ),
        )
        .returning({ id: workspaces.id });
      if (updated.length === 0) throw staleNameError();

      await invalidate(ctx.kv, await workspaceAudience(ctx.db, ctx.workspace), [listKey]);
    }),

  /**
   * Hides the workspace from everyone, owner included, until restored; nothing is deleted. The
   * owner keeps at least one active workspace, and a workspace that still holds chats is refused
   * (delete or move them first), as in Convex.
   */
  archive: ownedWorkspaceProcedure.mutation(async ({ ctx }) => {
    await ctx.db.transaction(async (tx) => {
      await lockUser(tx, ctx.workspace.ownerId);
      const [{ active } = { active: 0 }] = await tx
        .select({ active: count() })
        .from(workspaces)
        .where(and(eq(workspaces.ownerId, ctx.workspace.ownerId), isNull(workspaces.archivedAt)));
      if (active <= 1) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Keep at least one active workspace.",
        });
      }
      const [chat] = await tx
        .select({ id: chats.id })
        .from(chats)
        .where(eq(chats.workspaceId, ctx.workspace.id))
        .limit(1);
      if (chat) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Delete or move this workspace's chats first.",
        });
      }
      await tx
        .update(workspaces)
        .set({ archivedAt: new Date() })
        .where(eq(workspaces.id, ctx.workspace.id));
    });

    await invalidate(ctx.kv, await workspaceAudience(ctx.db, ctx.workspace), [
      { path: ["workspaces"] },
    ]);
  }),

  /** Restores an archived workspace with its members and configuration. Owner only. */
  restore: sessionProcedure.input(workspaceInput).mutation(async ({ ctx, input }) => {
    const [restored] = await ctx.db
      .update(workspaces)
      .set({ archivedAt: null })
      .where(and(eq(workspaces.id, input.workspace), eq(workspaces.ownerId, ctx.identity.id)))
      .returning({ id: workspaces.id, ownerId: workspaces.ownerId });
    if (!restored) throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found." });

    await invalidate(ctx.kv, await workspaceAudience(ctx.db, restored), [{ path: ["workspaces"] }]);
  }),

  ...memberProcedures,
  ...settingsProcedures,
});
