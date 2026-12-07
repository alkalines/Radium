import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { adminAuditEvents, instanceAdmins } from "platform/db/schema/admin";
import { session as sessions, user } from "platform/db/schema/auth";
import { chats } from "platform/db/schema/chats";
import { files } from "platform/db/schema/files";
import { jobs } from "platform/db/schema/jobs";
import { workspaces, workspaceMembers } from "platform/db/schema/workspaces";
import { checkHealth } from "platform/system/health";
import { router } from "platform/trpc/init";
import { sessionProcedure } from "platform/trpc/procedures";

import { ADMIN_AUDIT_ACTIONS, recordAdminAudit } from "./audit";
import { grantAdmin, hasInstanceGrant, revokeAdmin } from "./grants";
import { adminProcedure } from "./procedures";

/**
 * Instance-admin surface (`admin.*`). Every read returns account/workspace metadata and
 * aggregate counts or byte totals only — never chat content or sealed boxes, sealed names,
 * workspace settings, credentials or previews, telemetry, file bytes or E2EE coordinates,
 * session tokens/IPs, or jobs payloads/error text (see `specs/instance-admin/spec.md`).
 * Mutations run through `grants.ts` / the audit helper so each one is audit-recorded in the
 * same transaction; session revocation writes its audit row first because Better Auth deletes
 * sessions in its own transactions, outside ours.
 */

const epochMs = z.number().int().nonnegative();
const cursorSchema = z.object({
  createdAt: epochMs,
  id: z.string().min(1).max(128),
});
type Cursor = z.infer<typeof cursorSchema>;

const listInput = z.object({
  limit: z.number().int().min(1).max(200).default(100),
  cursor: cursorSchema.nullish(),
});

const userIdInput = z.object({ userId: z.string().min(1).max(128) });

const nextCursorSchema = cursorSchema.nullable();

/** Keyset predicate on `(createdAt, id)` descending lists: rows strictly after the cursor. */
function afterCursor(createdAt: AnyPgColumn, id: AnyPgColumn, cursor: Cursor) {
  const at = new Date(cursor.createdAt);
  return or(lt(createdAt, at), and(eq(createdAt, at), lt(id, cursor.id)));
}

/** Slices a `limit + 1` page query into rows plus the next cursor (null on the last page). */
function pageOf<T extends { createdAt: Date; id: string }>(
  rows: T[],
  limit: number,
): { rows: T[]; nextCursor: Cursor | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page,
    nextCursor:
      rows.length > limit && last ? { createdAt: last.createdAt.getTime(), id: last.id } : null,
  };
}

const adminRowSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  grantedById: z.string().nullable(),
  grantedByEmail: z.string().nullable(),
  createdAt: epochMs,
});

const userRowSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  createdAt: epochMs,
  ownedWorkspaceCount: z.number().int().nonnegative(),
  memberWorkspaceCount: z.number().int().nonnegative(),
  sessionCount: z.number().int().nonnegative(),
});

const workspaceRowSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  ownerEmail: z.string().nullable(),
  createdAt: epochMs,
  archivedAt: epochMs.nullable(),
  memberCount: z.number().int().nonnegative(),
  chatCount: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  storageBytes: z.number().nonnegative(),
});

const auditRowSchema = z.object({
  id: z.string(),
  actorId: z.string().nullable(),
  actorEmail: z.string().nullable(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  metadata: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .nullable(),
  source: z.enum(["procedure", "cli"]),
  createdAt: epochMs,
});

export const adminRouter = router({
  /** The caller's own grant status, for UI gating; answers `false` rather than refusing. */
  me: sessionProcedure
    .output(z.object({ isInstanceAdmin: z.boolean() }))
    .query(async ({ ctx }) => ({
      isInstanceAdmin: await hasInstanceGrant(ctx.db, ctx.identity.id),
    })),

  admins: router({
    /** Every grant with the account it belongs to and who granted it. */
    list: adminProcedure.output(z.array(adminRowSchema)).query(async ({ ctx }) => {
      const rows = await ctx.db
        .select({
          userId: instanceAdmins.userId,
          email: user.email,
          name: user.name,
          grantedById: instanceAdmins.grantedById,
          createdAt: instanceAdmins.createdAt,
        })
        .from(instanceAdmins)
        .innerJoin(user, eq(user.id, instanceAdmins.userId))
        .orderBy(desc(instanceAdmins.createdAt), desc(instanceAdmins.userId));

      const granterIds = [
        ...new Set(rows.flatMap((row) => (row.grantedById ? [row.grantedById] : []))),
      ];
      const granters =
        granterIds.length === 0
          ? []
          : await ctx.db
              .select({ id: user.id, email: user.email })
              .from(user)
              .where(inArray(user.id, granterIds));
      const granterEmail = new Map(granters.map((granter) => [granter.id, granter.email]));

      return rows.map((row) => ({
        userId: row.userId,
        email: row.email,
        name: row.name,
        grantedById: row.grantedById,
        grantedByEmail: row.grantedById ? (granterEmail.get(row.grantedById) ?? null) : null,
        createdAt: row.createdAt.getTime(),
      }));
    }),

    /** Grants instance admin to an existing user; audited in the same transaction. */
    grant: adminProcedure.input(userIdInput).mutation(async ({ ctx, input }) => {
      await grantAdmin(ctx.db, {
        targetUserId: input.userId,
        actorId: ctx.identity.id,
        source: "procedure",
      });
    }),

    /** Revokes a grant (never the last admin); audited in the same transaction. */
    revoke: adminProcedure.input(userIdInput).mutation(async ({ ctx, input }) => {
      await revokeAdmin(ctx.db, {
        targetUserId: input.userId,
        actorId: ctx.identity.id,
        source: "procedure",
      });
    }),
  }),

  users: router({
    /** Account metadata plus owned/member/session counts, newest first, keyset-paged. */
    list: adminProcedure
      .input(listInput)
      .output(z.object({ users: z.array(userRowSchema), nextCursor: nextCursorSchema }))
      .query(async ({ ctx, input }) => {
        const found = await ctx.db
          .select({
            id: user.id,
            email: user.email,
            name: user.name,
            createdAt: user.createdAt,
          })
          .from(user)
          .where(input.cursor ? afterCursor(user.createdAt, user.id, input.cursor) : undefined)
          .orderBy(desc(user.createdAt), desc(user.id))
          .limit(input.limit + 1);
        const { rows: page, nextCursor } = pageOf(found, input.limit);
        const ids = page.map((row) => row.id);
        if (ids.length === 0) return { users: [], nextCursor };

        const [ownedGroups, memberGroups, sessionGroups] = await Promise.all([
          ctx.db
            .select({ userId: workspaces.ownerId, n: sql<number>`count(*)::int` })
            .from(workspaces)
            .where(inArray(workspaces.ownerId, ids))
            .groupBy(workspaces.ownerId),
          ctx.db
            .select({ userId: workspaceMembers.userId, n: sql<number>`count(*)::int` })
            .from(workspaceMembers)
            .where(inArray(workspaceMembers.userId, ids))
            .groupBy(workspaceMembers.userId),
          ctx.db
            .select({ userId: sessions.userId, n: sql<number>`count(*)::int` })
            .from(sessions)
            .where(inArray(sessions.userId, ids))
            .groupBy(sessions.userId),
        ]);
        const owned = new Map(ownedGroups.map((group) => [group.userId, group.n]));
        const member = new Map(memberGroups.map((group) => [group.userId, group.n]));
        const sessionCounts = new Map(sessionGroups.map((group) => [group.userId, group.n]));

        return {
          users: page.map((row) => ({
            id: row.id,
            email: row.email,
            name: row.name,
            createdAt: row.createdAt.getTime(),
            ownedWorkspaceCount: owned.get(row.id) ?? 0,
            memberWorkspaceCount: member.get(row.id) ?? 0,
            sessionCount: sessionCounts.get(row.id) ?? 0,
          })),
          nextCursor,
        };
      }),

    /**
     * Revokes every session of a target user through Better Auth (which also clears the Valkey
     * copies and announces each ended session so live sockets close). The audit row commits
     * first: Better Auth's deletes run in their own transactions, so audit-then-revoke is the
     * ordering that can never apply an unaudited mutation; a failed revoke is retryable.
     */
    revokeSessions: adminProcedure.input(userIdInput).mutation(async ({ ctx, input }) => {
      const [target] = await ctx.db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, input.userId));
      if (!target) {
        throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
      }

      await ctx.db.transaction(async (tx) => {
        await recordAdminAudit(tx, {
          actorId: ctx.identity.id,
          action: ADMIN_AUDIT_ACTIONS.sessionsRevoked,
          targetType: "user",
          targetId: input.userId,
          source: "procedure",
        });
      });

      const context = await ctx.auth.$context;
      await context.internalAdapter.deleteUserSessions(input.userId);
    }),
  }),

  workspaces: router({
    /** Workspace metadata with owner and aggregate counts; no names, settings, or keys. */
    list: adminProcedure
      .input(listInput)
      .output(z.object({ workspaces: z.array(workspaceRowSchema), nextCursor: nextCursorSchema }))
      .query(async ({ ctx, input }) => {
        const found = await ctx.db
          .select({
            id: workspaces.id,
            ownerId: workspaces.ownerId,
            ownerEmail: user.email,
            createdAt: workspaces.createdAt,
            archivedAt: workspaces.archivedAt,
          })
          .from(workspaces)
          .leftJoin(user, eq(user.id, workspaces.ownerId))
          .where(
            input.cursor
              ? afterCursor(workspaces.createdAt, workspaces.id, input.cursor)
              : undefined,
          )
          .orderBy(desc(workspaces.createdAt), desc(workspaces.id))
          .limit(input.limit + 1);
        const { rows: page, nextCursor } = pageOf(found, input.limit);
        const ids = page.map((row) => row.id);
        if (ids.length === 0) return { workspaces: [], nextCursor };

        const [memberGroups, chatGroups, fileGroups] = await Promise.all([
          ctx.db
            .select({
              workspaceId: workspaceMembers.workspaceId,
              n: sql<number>`count(*)::int`,
            })
            .from(workspaceMembers)
            .where(inArray(workspaceMembers.workspaceId, ids))
            .groupBy(workspaceMembers.workspaceId),
          ctx.db
            .select({ workspaceId: chats.workspaceId, n: sql<number>`count(*)::int` })
            .from(chats)
            .where(inArray(chats.workspaceId, ids))
            .groupBy(chats.workspaceId),
          ctx.db
            .select({
              workspaceId: files.workspaceId,
              fileCount: sql<number>`count(*)::int`,
              bytes: sql<number>`coalesce(sum(${files.size}), 0)::float8`,
            })
            .from(files)
            .where(inArray(files.workspaceId, ids))
            .groupBy(files.workspaceId),
        ]);

        const members = new Map(memberGroups.map((group) => [group.workspaceId, group.n]));
        const chatCounts = new Map(chatGroups.map((group) => [group.workspaceId, group.n]));
        const fileCounts = new Map(fileGroups.map((group) => [group.workspaceId, group]));

        return {
          workspaces: page.map((row) => ({
            id: row.id,
            ownerId: row.ownerId,
            ownerEmail: row.ownerEmail,
            createdAt: row.createdAt.getTime(),
            archivedAt: row.archivedAt?.getTime() ?? null,
            memberCount: members.get(row.id) ?? 0,
            chatCount: chatCounts.get(row.id) ?? 0,
            fileCount: fileCounts.get(row.id)?.fileCount ?? 0,
            storageBytes: fileCounts.get(row.id)?.bytes ?? 0,
          })),
          nextCursor,
        };
      }),
  }),

  jobs: router({
    /** Outbox health: counts by state and type, oldest queued age, recent dead rows. No payloads. */
    overview: adminProcedure
      .output(
        z.object({
          totals: z.object({
            queued: z.number().int().nonnegative(),
            running: z.number().int().nonnegative(),
            done: z.number().int().nonnegative(),
            dead: z.number().int().nonnegative(),
          }),
          oldestQueuedAt: epochMs.nullable(),
          byType: z.array(
            z.object({
              type: z.string(),
              state: z.string(),
              count: z.number().int().nonnegative(),
            }),
          ),
          recentDead: z.array(
            z.object({
              id: z.string(),
              type: z.string(),
              attempts: z.number().int().nonnegative(),
              maxAttempts: z.number().int().nonnegative(),
              createdAt: epochMs,
              finishedAt: epochMs.nullable(),
            }),
          ),
        }),
      )
      .query(async ({ ctx }) => {
        const [stateGroups, typeGroups, oldest, dead] = await Promise.all([
          ctx.db
            .select({ state: jobs.state, n: sql<number>`count(*)::int` })
            .from(jobs)
            .groupBy(jobs.state),
          ctx.db
            .select({ type: jobs.type, state: jobs.state, n: sql<number>`count(*)::int` })
            .from(jobs)
            .groupBy(jobs.type, jobs.state)
            .orderBy(jobs.type, jobs.state),
          ctx.db
            .select({ at: sql<Date | null>`min(${jobs.createdAt})` })
            .from(jobs)
            .where(eq(jobs.state, "queued")),
          ctx.db
            .select({
              id: jobs.id,
              type: jobs.type,
              attempts: jobs.attempts,
              maxAttempts: jobs.maxAttempts,
              createdAt: jobs.createdAt,
              finishedAt: jobs.finishedAt,
            })
            .from(jobs)
            .where(eq(jobs.state, "dead"))
            .orderBy(desc(jobs.createdAt))
            .limit(20),
        ]);

        const totals = { queued: 0, running: 0, done: 0, dead: 0 };
        for (const group of stateGroups) totals[group.state] = group.n;

        return {
          totals,
          oldestQueuedAt: oldest[0]?.at ? new Date(oldest[0].at).getTime() : null,
          byType: typeGroups.map((group) => ({
            type: group.type,
            state: group.state,
            count: group.n,
          })),
          recentDead: dead.map((row) => ({
            id: row.id,
            type: row.type,
            attempts: row.attempts,
            maxAttempts: row.maxAttempts,
            createdAt: row.createdAt.getTime(),
            finishedAt: row.finishedAt?.getTime() ?? null,
          })),
        };
      }),
  }),

  storage: router({
    /** Storage usage from stored file metadata only: totals and top per-workspace/per-user. */
    overview: adminProcedure
      .output(
        z.object({
          totalFiles: z.number().int().nonnegative(),
          totalBytes: z.number().nonnegative(),
          byWorkspace: z.array(
            z.object({
              workspaceId: z.string(),
              fileCount: z.number().int().nonnegative(),
              bytes: z.number().nonnegative(),
            }),
          ),
          byUser: z.array(
            z.object({
              userId: z.string(),
              email: z.string().nullable(),
              fileCount: z.number().int().nonnegative(),
              bytes: z.number().nonnegative(),
            }),
          ),
        }),
      )
      .query(async ({ ctx }) => {
        const [totals, byWorkspace, byUser] = await Promise.all([
          ctx.db
            .select({
              totalFiles: sql<number>`count(*)::int`,
              totalBytes: sql<number>`coalesce(sum(${files.size}), 0)::float8`,
            })
            .from(files),
          ctx.db
            .select({
              workspaceId: files.workspaceId,
              fileCount: sql<number>`count(*)::int`,
              bytes: sql<number>`coalesce(sum(${files.size}), 0)::float8`,
            })
            .from(files)
            .groupBy(files.workspaceId)
            .orderBy(sql`coalesce(sum(${files.size}), 0) desc`)
            .limit(100),
          ctx.db
            .select({
              userId: files.uploaderId,
              email: user.email,
              fileCount: sql<number>`count(*)::int`,
              bytes: sql<number>`coalesce(sum(${files.size}), 0)::float8`,
            })
            .from(files)
            .leftJoin(user, eq(user.id, files.uploaderId))
            .groupBy(files.uploaderId, user.email)
            .orderBy(sql`coalesce(sum(${files.size}), 0) desc`)
            .limit(100),
        ]);

        return {
          totalFiles: totals[0]?.totalFiles ?? 0,
          totalBytes: totals[0]?.totalBytes ?? 0,
          byWorkspace,
          byUser,
        };
      }),
  }),

  /** Public reachability probe plus instance totals; no error details beyond the probe. */
  health: adminProcedure
    .output(
      z.object({
        status: z.enum(["ok", "degraded"]),
        postgres: z.boolean(),
        valkey: z.boolean(),
        userCount: z.number().int().nonnegative(),
        workspaceCount: z.number().int().nonnegative(),
        adminCount: z.number().int().nonnegative(),
      }),
    )
    .query(async ({ ctx }) => {
      const [health, userTotal, workspaceTotal, adminTotal] = await Promise.all([
        checkHealth(ctx),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(user),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(workspaces),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(instanceAdmins),
      ]);

      return {
        status: health.status,
        postgres: health.postgres,
        valkey: health.valkey,
        userCount: userTotal[0]?.n ?? 0,
        workspaceCount: workspaceTotal[0]?.n ?? 0,
        adminCount: adminTotal[0]?.n ?? 0,
      };
    }),

  audit: router({
    /** Append-only audit trail, newest first, keyset-paged. */
    list: adminProcedure
      .input(listInput)
      .output(z.object({ events: z.array(auditRowSchema), nextCursor: nextCursorSchema }))
      .query(async ({ ctx, input }) => {
        const found = await ctx.db
          .select({
            id: adminAuditEvents.id,
            actorId: adminAuditEvents.actorId,
            actorEmail: user.email,
            action: adminAuditEvents.action,
            targetType: adminAuditEvents.targetType,
            targetId: adminAuditEvents.targetId,
            metadata: adminAuditEvents.metadata,
            source: adminAuditEvents.source,
            createdAt: adminAuditEvents.createdAt,
          })
          .from(adminAuditEvents)
          .leftJoin(user, eq(user.id, adminAuditEvents.actorId))
          .where(
            input.cursor
              ? afterCursor(adminAuditEvents.createdAt, adminAuditEvents.id, input.cursor)
              : undefined,
          )
          .orderBy(desc(adminAuditEvents.createdAt), desc(adminAuditEvents.id))
          .limit(input.limit + 1);
        const { rows: page, nextCursor } = pageOf(found, input.limit);

        return {
          events: page.map((row) => ({ ...row, createdAt: row.createdAt.getTime() })),
          nextCursor,
        };
      }),
  }),
});
