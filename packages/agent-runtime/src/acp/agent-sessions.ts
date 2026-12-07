import { TRPCError } from "@trpc/server";
import {
  ACP_AGENT_SESSIONS_MAX,
  ACP_AGENT_SESSIONS_SYNC_CHUNK,
  acpAgentIdSchema,
  acpAgentSessionEntryInputSchema,
  acpAgentSessionEntrySchema,
  acpSignedCommandInputSchema,
  acpTokenSchema,
  acpWorkerErrorCodeSchema,
} from "contracts/acp/contract";
import {
  chatKeysSetupSchema,
  MAX_SEALED_TITLE_BYTES,
  sealedBoxSchema,
} from "contracts/e2ee/chat-keys";
import { isWorkerOnline } from "contracts/worker/presence";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { and, asc, desc, eq, exists, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { toBase64Url } from "radium-crypto";
import { z } from "zod";

import { announceChatChange, chatAudience } from "chatroom/chats/audience";
import { insertChat } from "chatroom/chats/router";
import { validateChatBox } from "chatroom/chats/sealing";
import { toBuffer } from "platform/db/bytes";
import {
  acpAgents,
  acpAgentSessions,
  acpCommands,
  acpSessions,
  workerAgents,
} from "../db/schema/acp";
import { chatMembers, chats } from "platform/db/schema/chats";
import { projects } from "platform/db/schema/projects";
import { projectFolders } from "platform/db/schema/workers";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { notifyWorkers } from "../workers/downlink";
import { lastSeen } from "../workers/presence";
import { workerProcedure } from "../workers/procedures";
import { requireActiveWorker } from "../workers/selection";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { findWorkerAgent } from "./agents";
import { insertCommand, requireCertifiedWorker, verifySignedCommand } from "./policy";

/*
 * The owner-only index of the sessions each list-capable agent has on each Worker (docs/ACP/
 * Sessions.md "Agent session index"): metadata only, titles sealed to the owner key by the
 * Worker. Sessions created anywhere (Radium, Zed, the agent's CLI) can be browsed and opened.
 */

/** Index rows per page. */
const INDEX_PAGE_MAX = 100;
/** A sync is not re-requested within this long after the last one finished. */
const SYNC_DEBOUNCE_MS = 60_000;

/** A directory without trailing separators; the root keeps its own. */
function bareDirectory(directory: string) {
  return directory.replace(/[\\/]+$/, "") || directory;
}

/** {@link bareDirectory} in SQL, for index rows. */
function bareColumn(column: SQL | typeof acpAgentSessions.cwd) {
  return sql`coalesce(nullif(rtrim(${column}, '/\\'), ''), ${column})`;
}

/**
 * The Project of each Worker folder (`workerId`, bare directory), the earliest Project winning
 * when several share a folder. Bounded by the workspace's Project cap.
 */
async function folderProjects(db: Database, workspaceId: string) {
  const rows = await db
    .select({
      projectId: projectFolders.projectId,
      workerId: projectFolders.workerId,
      directory: projectFolders.directory,
    })
    .from(projectFolders)
    .innerJoin(projects, eq(projects.id, projectFolders.projectId))
    .where(eq(projects.workspaceId, workspaceId))
    .orderBy(asc(projects.createdAt), asc(projects.id));
  const folders = new Map<string, { workerId: string; directory: string; projectId: string }>();
  for (const row of rows) {
    const key = `${row.workerId}\0${bareDirectory(row.directory)}`;
    if (!folders.has(key)) {
      folders.set(key, {
        workerId: row.workerId,
        directory: bareDirectory(row.directory),
        projectId: row.projectId,
      });
    }
  }
  return folders;
}

/** Whether an index row's (Worker, directory) is one of `folders`. */
function inFolders(folders: { workerId: string; directory: string }[]): SQL {
  if (folders.length === 0) return sql`false`;
  return sql`(${acpAgentSessions.workerId}, ${bareColumn(acpAgentSessions.cwd)}) in (${sql.join(
    folders.map((folder) => sql`(${folder.workerId}, ${folder.directory})`),
    sql`, `,
  )})`;
}

const cursorSchema = z.object({
  at: z.number(),
  workerId: z.string().max(64),
  agentId: z.string().max(64),
  sessionId: z.string().max(256),
});

/** Keyset after `cursor` in (updated_at desc, worker, agent, session) order. */
function afterCursor(cursor: z.infer<typeof cursorSchema> | null | undefined): SQL | undefined {
  if (!cursor) return undefined;
  return sql`(${acpAgentSessions.updatedAt}, ${acpAgentSessions.workerId}, ${acpAgentSessions.agentId}, ${acpAgentSessions.sessionId}) < (${new Date(cursor.at)}, ${cursor.workerId}, ${cursor.agentId}, ${cursor.sessionId})`;
}

const indexRowSchema = z.object({
  workerId: z.string(),
  agentId: z.string(),
  sessionId: z.string(),
  cwd: z.string(),
  /** Sealed to the workspace owner key epoch `epoch` by the Worker. */
  sealedTitle: z.object({ epoch: z.number(), box: z.string() }).nullable(),
  updatedAt: z.number(),
  chatId: z.string().nullable(),
  project: z.string().nullable(),
});

const pageSchema = z.object({
  page: z.array(indexRowSchema),
  continueCursor: cursorSchema.nullable(),
});

type IndexRow = typeof acpAgentSessions.$inferSelect;

async function indexPage(
  db: Database,
  workspaceId: string,
  rows: IndexRow[],
  limit: number,
): Promise<z.infer<typeof pageSchema>> {
  const folders = await folderProjects(db, workspaceId);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    page: page.map((row) => ({
      workerId: row.workerId,
      agentId: row.agentId,
      sessionId: row.sessionId,
      cwd: row.cwd,
      sealedTitle:
        row.sealedTitle && row.sealedTitleEpoch !== null
          ? { epoch: row.sealedTitleEpoch, box: toBase64Url(row.sealedTitle) }
          : null,
      updatedAt: row.updatedAt.getTime(),
      chatId: row.chatId,
      project: folders.get(`${row.workerId}\0${bareDirectory(row.cwd)}`)?.projectId ?? null,
    })),
    continueCursor:
      rows.length > limit && last
        ? {
            at: last.updatedAt.getTime(),
            workerId: last.workerId,
            agentId: last.agentId,
            sessionId: last.sessionId,
          }
        : null,
  };
}

/** After the index changed: the owner's index lists refetch. */
export async function announceAgentSessions(
  kv: Kv,
  workspace: { id: string; ownerId: string },
): Promise<void> {
  await invalidate(
    kv,
    [workspace.ownerId],
    [
      { path: ["acp", "sessionIndex"], input: { workspace: workspace.id } },
      { path: ["acp", "unopenedSessions"], input: { workspace: workspace.id } },
      { path: ["acp", "agents"], input: { workspace: workspace.id } },
    ],
  );
}

const pageInput = z.object({
  cursor: cursorSchema.nullish(),
  limit: z.number().int().min(1).max(INDEX_PAGE_MAX).default(30),
});

/**
 * Visibility of the chat an index row is joined to (`chats` on the left join): a workspace-scope
 * chat, the caller's own chat, or a shared chat the caller belongs to.
 */
function visibleLinkedChat(db: Database, userId: string): SQL | undefined {
  const member = db
    .select({ one: sql`1` })
    .from(chatMembers)
    .where(and(eq(chatMembers.chatId, chats.id), eq(chatMembers.userId, userId)));
  return or(
    eq(chats.scope, "workspace"),
    eq(chats.userId, userId),
    and(eq(chats.scope, "shared"), exists(member)),
  );
}

/** Browser procedures of the `acp` router for the agent session index (owner only). */
export const acpAgentSessionProcedures = {
  /**
   * One agent's indexed sessions, newest first. Rows linked to a chat the owner cannot see
   * (another member's personal chat) are left out.
   */
  sessionIndex: ownedWorkspaceProcedure
    .input(pageInput.extend({ agentId: acpAgentIdSchema }))
    .output(pageSchema)
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({ row: acpAgentSessions })
        .from(acpAgentSessions)
        .leftJoin(chats, eq(chats.id, acpAgentSessions.chatId))
        .where(
          and(
            eq(acpAgentSessions.workspaceId, ctx.workspace.id),
            eq(acpAgentSessions.agentId, input.agentId),
            or(isNull(acpAgentSessions.chatId), visibleLinkedChat(ctx.db, ctx.identity.id)),
            afterCursor(input.cursor),
          ),
        )
        .orderBy(
          desc(acpAgentSessions.updatedAt),
          desc(acpAgentSessions.workerId),
          desc(acpAgentSessions.agentId),
          desc(acpAgentSessions.sessionId),
        )
        .limit(input.limit + 1);
      return indexPage(
        ctx.db,
        ctx.workspace.id,
        rows.map((row) => row.row),
        input.limit,
      );
    }),

  /**
   * Sessions of enabled agents Radium has not opened yet, newest first, for Home's lists:
   * `project` narrows to that Project's folders (exact folder, either spelling), `null` to
   * sessions outside every Project folder.
   */
  unopenedSessions: ownedWorkspaceProcedure
    .input(pageInput.extend({ project: z.string().max(64).nullable().optional() }))
    .output(pageSchema)
    .query(async ({ ctx, input }) => {
      let folderFilter: SQL | undefined;
      if (input.project !== undefined) {
        const folders = [...(await folderProjects(ctx.db, ctx.workspace.id)).values()];
        folderFilter =
          input.project === null
            ? sql`not ${inFolders(folders)}`
            : inFolders(folders.filter((folder) => folder.projectId === input.project));
      }
      const enabled = ctx.db
        .select({ one: sql`1` })
        .from(acpAgents)
        .where(
          and(
            eq(acpAgents.workspaceId, acpAgentSessions.workspaceId),
            eq(acpAgents.agentId, acpAgentSessions.agentId),
            eq(acpAgents.enabled, true),
          ),
        );
      const rows = await ctx.db
        .select()
        .from(acpAgentSessions)
        .where(
          and(
            eq(acpAgentSessions.workspaceId, ctx.workspace.id),
            isNull(acpAgentSessions.chatId),
            exists(enabled),
            folderFilter,
            afterCursor(input.cursor),
          ),
        )
        .orderBy(
          desc(acpAgentSessions.updatedAt),
          desc(acpAgentSessions.workerId),
          desc(acpAgentSessions.agentId),
          desc(acpAgentSessions.sessionId),
        )
        .limit(input.limit + 1);
      return indexPage(ctx.db, ctx.workspace.id, rows, input.limit);
    }),

  /**
   * Asks each online Worker whose agent can list sessions to refresh its index, once per minute
   * at most and never twice at a time. Each Worker needs its own owner-signed `sync_sessions`
   * command (`signed`); Workers without one, or not certified, are skipped.
   */
  syncSessions: ownedWorkspaceProcedure
    .input(
      z.object({
        agentId: acpAgentIdSchema,
        signed: z.array(acpSignedCommandInputSchema.extend({ workerId: workerIdSchema })).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const reports = await ctx.db
        .select()
        .from(workerAgents)
        .where(
          and(
            eq(workerAgents.workspaceId, ctx.workspace.id),
            eq(workerAgents.agentId, input.agentId),
          ),
        );
      const now = Date.now();
      const seen = await lastSeen(
        ctx.kv,
        reports.map((report) => report.workerId),
      );
      const notified: string[] = [];
      for (const report of reports) {
        if (report.status !== "ready" || !report.capabilities.list) continue;
        const sync = report.sessionsSync;
        if (sync && sync.status !== "failed" && now - sync.at < SYNC_DEBOUNCE_MS) continue;
        if (!isWorkerOnline(seen.get(report.workerId), now)) continue;
        const signed = input.signed.find((entry) => entry.workerId === report.workerId);
        if (!signed) continue;
        try {
          await requireCertifiedWorker(ctx.db, ctx.workspace, report.workerId);
        } catch {
          continue;
        }
        const [active] = await ctx.db
          .select({ id: acpCommands.id })
          .from(acpCommands)
          .where(
            and(
              eq(acpCommands.workerId, report.workerId),
              eq(acpCommands.kind, "sync_sessions"),
              eq(acpCommands.agentId, input.agentId),
              inArray(acpCommands.status, ["pending", "claimed"]),
            ),
          );
        if (active) continue;
        await verifySignedCommand(ctx.db, {
          workspaceId: ctx.workspace.id,
          workerId: report.workerId,
          chatId: "",
          kind: "sync_sessions",
          userId: ctx.identity.id,
          signed,
        });
        const command = await insertCommand(ctx.db, {
          workspaceId: ctx.workspace.id,
          workerId: report.workerId,
          chatId: null,
          kind: "sync_sessions",
          agentId: input.agentId,
          signed,
          byUserId: ctx.identity.id,
        });
        if (command.created) notified.push(report.workerId);
      }
      await notifyWorkers(ctx.kv, notified, "acp-commands");
    }),

  /**
   * Opens an indexed agent session as a new personal chat (or returns the chat already bound to
   * it), even while its Worker is offline. The owner's browser creates the chat keys, seals the
   * index title to them and then publishes the binding with its import proof.
   */
  openSession: ownedWorkspaceProcedure
    .input(
      z.object({
        worker: workerIdSchema,
        agentId: acpAgentIdSchema,
        sessionId: acpTokenSchema(),
        keys: chatKeysSetupSchema,
        sealedTitle: sealedBoxSchema(MAX_SEALED_TITLE_BYTES).optional(),
      }),
    )
    .output(z.object({ chatId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // A row linked to a chat the caller cannot see answers like a missing row, as in
      // `sessionIndex`; only unlinked rows and visible linked chats proceed.
      const [found] = await ctx.db
        .select({ row: acpAgentSessions })
        .from(acpAgentSessions)
        .leftJoin(chats, eq(chats.id, acpAgentSessions.chatId))
        .where(
          and(
            eq(acpAgentSessions.workerId, input.worker),
            eq(acpAgentSessions.agentId, input.agentId),
            eq(acpAgentSessions.sessionId, input.sessionId),
            eq(acpAgentSessions.workspaceId, ctx.workspace.id),
            or(isNull(acpAgentSessions.chatId), visibleLinkedChat(ctx.db, ctx.identity.id)),
          ),
        );
      const row = found?.row;
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent session not found." });
      if (row.chatId) return { chatId: row.chatId };
      if (input.sealedTitle) validateChatBox(input.sealedTitle, 1);

      await requireActiveWorker(ctx.db, ctx.workspace.id, input.worker);
      await requireCertifiedWorker(ctx.db, ctx.workspace, input.worker);
      const report = await findWorkerAgent(ctx.db, input.worker, input.agentId);
      if (!report) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This agent is not available on that Worker.",
        });
      }
      if (!report.capabilities.loadSession && !report.capabilities.resume) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This agent cannot reopen sessions.",
        });
      }
      const project =
        (await folderProjects(ctx.db, ctx.workspace.id)).get(
          `${row.workerId}\0${bareDirectory(row.cwd)}`,
        )?.projectId ?? undefined;

      const chat = await ctx.db.transaction(async (tx) => {
        const created = await insertChat(
          tx,
          { scope: "personal", keys: input.keys, project, files: [], worker: undefined },
          ctx.workspace,
          ctx.identity.id,
        );
        await tx
          .update(chats)
          .set({
            lastInteractionAt: row.updatedAt,
            ...(input.sealedTitle
              ? { sealedTitle: toBuffer(input.sealedTitle.box), sealedTitleEpoch: 1 }
              : {}),
          })
          .where(eq(chats.id, created.id));
        await tx.insert(acpSessions).values({
          chatId: created.id,
          workspaceId: ctx.workspace.id,
          workerId: input.worker,
          agentId: input.agentId,
          profile: "native",
          agentVersion: report.version,
          cwd: row.cwd,
          sessionId: input.sessionId,
          status: "idle",
        });
        // The index row links to the first chat that opens it; a concurrent open loses here.
        const linked = await tx
          .update(acpAgentSessions)
          .set({ chatId: created.id })
          .where(
            and(
              eq(acpAgentSessions.workerId, row.workerId),
              eq(acpAgentSessions.agentId, row.agentId),
              eq(acpAgentSessions.sessionId, row.sessionId),
              isNull(acpAgentSessions.chatId),
            ),
          )
          .returning({ chatId: acpAgentSessions.chatId });
        if (linked.length === 0) {
          throw new TRPCError({ code: "CONFLICT", message: "This session was opened meanwhile." });
        }
        return created;
      });
      await Promise.all([
        announceChatChange(ctx.kv, await chatAudience(ctx.db, chat, ctx.workspace), {
          id: chat.id,
          workspaceId: chat.workspaceId,
        }),
        announceAgentSessions(ctx.kv, ctx.workspace),
      ]);
      return { chatId: chat.id };
    }),
};

/** Machine procedures of the `worker.acp` router for the agent session index. */
export const acpAgentSessionMachineProcedures = {
  /** This Worker's index of one agent, read once before computing a metadata-only diff. */
  knownSessions: workerProcedure
    .input(z.object({ agentId: acpAgentIdSchema }))
    .output(z.array(acpAgentSessionEntrySchema))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(acpAgentSessions)
        .where(
          and(
            eq(acpAgentSessions.workerId, ctx.worker.id),
            eq(acpAgentSessions.agentId, input.agentId),
          ),
        )
        .limit(ACP_AGENT_SESSIONS_MAX);
      return rows.map((row) => ({
        sessionId: row.sessionId,
        cwd: row.cwd,
        ...(row.sealedTitle && row.sealedTitleEpoch !== null
          ? { sealedTitle: { epoch: row.sealedTitleEpoch, box: toBase64Url(row.sealedTitle) } }
          : {}),
        ...(row.titleTag !== null ? { titleTag: row.titleTag } : {}),
        updatedAt: row.updatedAt.getTime(),
      }));
    }),

  /**
   * Applies one chunk of an index sync: `start` marks it running, upserts write only changed
   * rows, removals delete, `finish` records the outcome (an error is a fixed code). New rows link
   * to a chat already bound to the session.
   */
  syncSessions: workerProcedure
    .input(
      z.object({
        agentId: acpAgentIdSchema,
        upserts: z.array(acpAgentSessionEntryInputSchema).max(ACP_AGENT_SESSIONS_SYNC_CHUNK),
        removals: z.array(acpTokenSchema()).max(ACP_AGENT_SESSIONS_SYNC_CHUNK),
        start: z.boolean().optional(),
        finish: z
          .union([
            z.object({
              count: z.number().int().min(0).max(ACP_AGENT_SESSIONS_MAX),
              truncated: z.boolean(),
            }),
            z.object({ error: acpWorkerErrorCodeSchema }),
          ])
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workerId = ctx.worker.id;
      const report = await findWorkerAgent(ctx.db, workerId, input.agentId);
      if (!report) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not reported." });

      await ctx.db.transaction(async (tx) => {
        if (input.upserts.length > 0) {
          const bound = tx
            .select({ chatId: acpSessions.chatId })
            .from(acpSessions)
            .where(
              and(
                eq(acpSessions.workerId, workerId),
                eq(acpSessions.agentId, input.agentId),
                eq(acpSessions.sessionId, acpAgentSessions.sessionId),
              ),
            );
          await tx
            .insert(acpAgentSessions)
            .values(
              input.upserts.map((entry) => ({
                workerId,
                agentId: input.agentId,
                sessionId: entry.sessionId,
                workspaceId: ctx.worker.workspaceId,
                cwd: entry.cwd,
                sealedTitle: entry.sealedTitle ? toBuffer(entry.sealedTitle.box) : null,
                sealedTitleEpoch: entry.sealedTitle?.epoch ?? null,
                titleTag: entry.titleTag ?? null,
                updatedAt: new Date(entry.updatedAt),
              })),
            )
            .onConflictDoUpdate({
              target: [
                acpAgentSessions.workerId,
                acpAgentSessions.agentId,
                acpAgentSessions.sessionId,
              ],
              set: {
                cwd: sql`excluded.cwd`,
                sealedTitle: sql`excluded.sealed_title`,
                sealedTitleEpoch: sql`excluded.sealed_title_epoch`,
                titleTag: sql`excluded.title_tag`,
                updatedAt: sql`excluded.updated_at`,
              },
              // Unchanged rows are not rewritten.
              setWhere: sql`(${acpAgentSessions.cwd}, ${acpAgentSessions.titleTag}, ${acpAgentSessions.sealedTitleEpoch}, ${acpAgentSessions.updatedAt}) is distinct from (excluded.cwd, excluded.title_tag, excluded.sealed_title_epoch, excluded.updated_at)`,
            });
          await tx
            .update(acpAgentSessions)
            .set({ chatId: sql`(${bound})` })
            .where(
              and(
                eq(acpAgentSessions.workerId, workerId),
                eq(acpAgentSessions.agentId, input.agentId),
                inArray(
                  acpAgentSessions.sessionId,
                  input.upserts.map((entry) => entry.sessionId),
                ),
                isNull(acpAgentSessions.chatId),
                exists(bound),
              ),
            );
        }
        if (input.removals.length > 0) {
          await tx
            .delete(acpAgentSessions)
            .where(
              and(
                eq(acpAgentSessions.workerId, workerId),
                eq(acpAgentSessions.agentId, input.agentId),
                inArray(acpAgentSessions.sessionId, input.removals),
              ),
            );
        }
        let sync: (typeof workerAgents.$inferInsert)["sessionsSync"] = null;
        if (input.finish && "error" in input.finish) {
          sync = { status: "failed", at: Date.now(), error: input.finish.error };
        } else if (input.finish) {
          sync = {
            status: "done",
            at: Date.now(),
            count: input.finish.count,
            truncated: input.finish.truncated,
          };
        } else if (input.start) {
          sync = { status: "running", at: Date.now() };
        }
        if (sync) {
          await tx
            .update(workerAgents)
            .set({ sessionsSync: sync })
            .where(
              and(eq(workerAgents.workerId, workerId), eq(workerAgents.agentId, input.agentId)),
            );
        }
      });
      await announceAgentSessions(ctx.kv, {
        id: ctx.worker.workspaceId,
        ownerId: ctx.worker.ownerId,
      });
    }),
};
