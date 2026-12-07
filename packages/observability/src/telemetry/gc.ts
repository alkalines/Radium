import { sql } from "drizzle-orm";
import { z } from "zod";

import { enqueue, type Transaction } from "platform/jobs/enqueue";
import { defineJobType } from "platform/jobs/registry";
import type { Database } from "platform/ports/types";

/**
 * Job collecting the unreferenced telemetry nodes and blobs of one workspace. Enqueued in the same
 * transaction as every deletion of requests (owner delete, retention, chat deletion), and by a
 * daily sweep for deletions that cascade without a writer (account or workspace removal paths).
 */
export const TELEMETRY_GC_JOB = "telemetry:gc";

export const telemetryGcPayloadSchema = z.object({ workspaceId: z.string() });

// Producer-side registration (chatroom registers the same type for its deletion enqueue);
// the schema exists wherever an enqueuing module is imported, the host completes the handler.
defineJobType(TELEMETRY_GC_JOB, telemetryGcPayloadSchema);

/** Advisory-lock class shared by {@link collectGarbage} and {@link lockTelemetryWrites}. */
const GC_LOCK_CLASS = 0x7e1e;

/**
 * Queues a collection for the workspace inside the caller's transaction; a collection already
 * queued covers this one. Call `wakeJobRunners` after the transaction commits.
 */
export function enqueueTelemetryGc(tx: Transaction, workspaceId: string) {
  return enqueue(tx, {
    type: TELEMETRY_GC_JOB,
    payload: { workspaceId },
    dedupeKey: `${TELEMETRY_GC_JOB}:${workspaceId}`,
  });
}

/**
 * Shared lock capture takes before it links nodes and blobs, so a collection (exclusive, same
 * key) never deletes a row a still-uncommitted capture is about to reference. Held to the end of
 * the transaction; captures do not block each other.
 */
export async function lockTelemetryWrites(tx: Transaction, workspaceId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(${GC_LOCK_CLASS}, hashtext(${workspaceId}))`,
  );
}

/**
 * Nodes and blobs the requests of `workspace` still reach: every request's input and output node
 * with all their ancestors (parent chains are what share prefixes), the blobs of those nodes, the
 * request-level system/toolset/params/headers blobs, and the tools of live toolsets.
 */
const liveNodes = (workspaceId: string) => sql`
  live_nodes(id) as (
    select input_node_id from telemetry_requests
      where workspace_id = ${workspaceId} and input_node_id is not null
    union
    select output_node_id from telemetry_requests
      where workspace_id = ${workspaceId} and output_node_id is not null
    union
    select n.parent_id from telemetry_nodes n join live_nodes l on l.id = n.id
      where n.parent_id is not null
  )`;

const liveBlobs = (workspaceId: string) => sql`
  live_blobs(id) as (
    select blob_id from telemetry_nodes where workspace_id = ${workspaceId}
    union
    select system_blob_id from telemetry_requests
      where workspace_id = ${workspaceId} and system_blob_id is not null
    union
    select toolset_blob_id from telemetry_requests
      where workspace_id = ${workspaceId} and toolset_blob_id is not null
    union
    select params_blob_id from telemetry_requests
      where workspace_id = ${workspaceId} and params_blob_id is not null
    union
    select headers_blob_id from telemetry_requests
      where workspace_id = ${workspaceId} and headers_blob_id is not null
    union
    select tt.tool_id from telemetry_toolset_tools tt
      join telemetry_requests r on r.toolset_blob_id = tt.toolset_id
      where r.workspace_id = ${workspaceId}
  )`;

export interface GarbageCollected {
  nodes: number;
  blobs: number;
}

/**
 * Per-workspace mark and sweep in SQL. Nodes first (a live node's parent is live, so a dead node
 * only has dead children and one statement removes them all), then the membership rows of dead
 * toolsets, then the dead blobs; the foreign keys are `NO ACTION`, so the order is what keeps
 * every statement valid. Runs in one transaction under the workspace's exclusive GC lock.
 * Idempotent; a second run finds nothing.
 */
export async function collectGarbage(db: Database, workspaceId: string): Promise<GarbageCollected> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${GC_LOCK_CLASS}, hashtext(${workspaceId}))`);

    const [nodes] = await tx.execute<{ n: number }>(sql`
      with recursive ${liveNodes(workspaceId)},
      dead as (
        delete from telemetry_nodes n
        where n.workspace_id = ${workspaceId}
          and not exists (select 1 from live_nodes l where l.id = n.id)
        returning 1
      )
      select count(*)::int as n from dead
    `);

    await tx.execute(sql`
      with ${liveBlobs(workspaceId)}
      delete from telemetry_toolset_tools tt
      using telemetry_blobs b
      where b.id = tt.toolset_id
        and b.workspace_id = ${workspaceId}
        and b.kind = 'toolset'
        and not exists (select 1 from live_blobs l where l.id = b.id)
    `);

    const [blobs] = await tx.execute<{ n: number }>(sql`
      with ${liveBlobs(workspaceId)},
      dead as (
        delete from telemetry_blobs b
        where b.workspace_id = ${workspaceId}
          and not exists (select 1 from live_blobs l where l.id = b.id)
        returning 1
      )
      select count(*)::int as n from dead
    `);

    return { nodes: nodes?.n ?? 0, blobs: blobs?.n ?? 0 };
  });
}

/**
 * The `telemetry:gc` handler, bound by the host to its process database (the registration lives
 * in the host's `jobs/handlers.ts`, completing the producer-side type chatroom registers).
 */
export function createTelemetryGcHandler(getDb: () => Promise<Database>) {
  return async ({ workspaceId }: z.output<typeof telemetryGcPayloadSchema>) => {
    await collectGarbage(await getDb(), workspaceId);
  };
}

/**
 * Queues a collection for every workspace that holds telemetry blobs. The daily safety net for
 * deletions that cascade without enqueueing one (account deletion).
 *
 * @returns the workspaces queued; wake the runners when it is positive.
 */
export async function enqueueGcForAllWorkspaces(db: Database): Promise<number> {
  const rows = await db.execute<{ id: string }>(sql`
    select w.id from workspaces w
    where exists (select 1 from telemetry_blobs b where b.workspace_id = w.id)
  `);
  const BATCH = 200;
  for (let offset = 0; offset < rows.length; offset += BATCH) {
    await db.transaction(async (tx) => {
      for (const { id } of rows.slice(offset, offset + BATCH)) await enqueueTelemetryGc(tx, id);
    });
  }
  return rows.length;
}
