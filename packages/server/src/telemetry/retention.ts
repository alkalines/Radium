import { and, eq, exists, isNull, or, sql } from "drizzle-orm";

import { visibleIn } from "chatroom/chats/access";
import { chats } from "platform/db/schema/chats";
import { telemetryRequests, telemetrySessions } from "platform/db/schema/telemetry";
import { workspaceSettings } from "platform/db/schema/workspaces";
import type { Transaction } from "platform/jobs/enqueue";
import type { Database } from "platform/ports/types";
import { enqueueTelemetryGc } from "./gc";
import type { TelemetryScope } from "./reads";

const DAY_MS = 86_400_000;

/**
 * Deletes one request the owner may see. Blobs and nodes it referenced are collected by the
 * `telemetry:gc` job enqueued here, in the same transaction.
 *
 * @returns whether a request was deleted (a hidden or missing request reads the same).
 */
export async function deleteRequest(tx: Transaction, scope: TelemetryScope, requestId: string) {
  const visible = tx
    .select({ one: sql`1` })
    .from(chats)
    .where(and(eq(chats.id, telemetryRequests.chatId), visibleIn(scope.id, scope.ownerId)));
  const deleted = await tx
    .delete(telemetryRequests)
    .where(
      and(
        eq(telemetryRequests.id, requestId),
        eq(telemetryRequests.workspaceId, scope.id),
        or(isNull(telemetryRequests.chatId), exists(visible)),
      ),
    )
    .returning({ id: telemetryRequests.id });
  if (deleted.length === 0) return false;
  await enqueueTelemetryGc(tx, scope.id);
  return true;
}

/**
 * Deletes a session the owner may see with its requests, in one statement each. Requests of
 * another chat that share the key stay (the session is then kept too), so the delete never
 * reaches into a chat the session does not belong to.
 *
 * @returns whether the session existed and was visible.
 */
export async function deleteSession(tx: Transaction, scope: TelemetryScope, sessionId: string) {
  const visible = tx
    .select({ one: sql`1` })
    .from(chats)
    .where(and(eq(chats.id, telemetrySessions.chatId), visibleIn(scope.id, scope.ownerId)));
  const [session] = await tx
    .select({ id: telemetrySessions.id, chatId: telemetrySessions.chatId })
    .from(telemetrySessions)
    .where(
      and(
        eq(telemetrySessions.id, sessionId),
        eq(telemetrySessions.workspaceId, scope.id),
        or(isNull(telemetrySessions.chatId), exists(visible)),
      ),
    )
    .for("update");
  if (!session) return false;

  await tx
    .delete(telemetryRequests)
    .where(
      and(
        eq(telemetryRequests.sessionId, session.id),
        session.chatId === null
          ? isNull(telemetryRequests.chatId)
          : or(isNull(telemetryRequests.chatId), eq(telemetryRequests.chatId, session.chatId)),
      ),
    );
  await tx
    .delete(telemetrySessions)
    .where(
      and(
        eq(telemetrySessions.id, session.id),
        sql`not exists (select 1 from telemetry_requests r where r.session_id = ${telemetrySessions.id})`,
      ),
    );
  await enqueueTelemetryGc(tx, scope.id);
  return true;
}

export interface PruneResult {
  /** Requests and sessions deleted, over every workspace with a retention. */
  requests: number;
  sessions: number;
  /** Workspaces a collection was enqueued for. */
  workspaces: string[];
}

/**
 * Applies each workspace's `retentionDays`: one set-based delete of the requests started before
 * the cutoff, then the sessions past the cutoff that no longer have requests, in one transaction
 * per workspace that also enqueues its collection. Nothing else is touched: a request younger
 * than the cutoff, or of a workspace without a retention, is never deleted.
 */
export async function pruneExpired(db: Database, now: Date = new Date()): Promise<PruneResult> {
  const retained = await db
    .select({
      workspaceId: workspaceSettings.workspaceId,
      days: sql<number>`(${workspaceSettings.telemetry}->>'retentionDays')::int`,
    })
    .from(workspaceSettings)
    .where(sql`${workspaceSettings.telemetry}->>'retentionDays' is not null`);

  const result: PruneResult = { requests: 0, sessions: 0, workspaces: [] };
  for (const { workspaceId, days } of retained) {
    const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
    const deleted = await db.transaction(async (tx) => {
      const [requests] = await tx.execute<{ n: number }>(sql`
        with deleted as (
          delete from telemetry_requests
          where workspace_id = ${workspaceId} and started_at < ${cutoff}::timestamptz
          returning 1
        )
        select count(*)::int as n from deleted
      `);
      const [sessions] = await tx.execute<{ n: number }>(sql`
        with deleted as (
          delete from telemetry_sessions s
          where s.workspace_id = ${workspaceId} and s.started_at < ${cutoff}::timestamptz
            and not exists (select 1 from telemetry_requests r where r.session_id = s.id)
          returning 1
        )
        select count(*)::int as n from deleted
      `);
      const counts = { requests: requests?.n ?? 0, sessions: sessions?.n ?? 0 };
      if (counts.requests > 0) await enqueueTelemetryGc(tx, workspaceId);
      return counts;
    });
    result.requests += deleted.requests;
    result.sessions += deleted.sessions;
    if (deleted.requests > 0) result.workspaces.push(workspaceId);
  }
  return result;
}
