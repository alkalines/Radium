import { TRPCError } from "@trpc/server";
import {
  buildBranchLanes,
  type LineageParent,
  MAX_TELEMETRY_MESSAGE_PAGE,
  sharedPrefixDepth,
  type TelemetryChangedField,
  type TelemetryBlobView,
  type TelemetryCursor,
} from "contracts/telemetry/reads";
import type {
  StoredTelemetryAttempt,
  TelemetryChanges,
  TelemetryRequestStatus,
} from "contracts/telemetry/telemetry";
import {
  type AnyColumn,
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  gte,
  inArray,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { toBase64Url } from "radium-crypto";

import { visibleIn } from "chatroom/chats/access";
import { chats } from "platform/db/schema/chats";
import {
  telemetryBlobs,
  telemetryNodes,
  telemetryRequests,
  telemetrySessions,
  telemetryToolsetTools,
} from "platform/db/schema/telemetry";
import type { TelemetryRequestRow } from "platform/db/schema/telemetry";
import type { Database } from "platform/ports/types";

/*
 * The owner's telemetry reads, set-based. Every read is scoped to one workspace and to what the
 * owner may see: a request or session attributed to a chat appears only when the owner can see
 * that chat (`visibleIn`; personal chats of other members and unlisted shared chats stay hidden
 * even from the owner, privacy invariant 7). Visibility is part of the SQL `where`, so pages are
 * full and a hidden row is indistinguishable from a missing one.
 */

/** The workspace a read runs in and the owner whose chat visibility applies. */
export type TelemetryScope = { id: string; ownerId: string };

const SESSION_REQUEST_SCAN = 100;
const SUMMARY_TOP_MODELS = 5;

const nullable = <T>(value: T | null): T | undefined => value ?? undefined;

/** `chatId` is empty or names a chat the owner sees; usable in `where` and as a selected flag. */
function chatVisible(db: Database, chatId: AnyColumn, scope: TelemetryScope): SQL {
  const visible = db
    .select({ one: sql`1` })
    .from(chats)
    .where(and(eq(chats.id, chatId), visibleIn(scope.id, scope.ownerId)));
  return or(isNull(chatId), exists(visible))!;
}

function afterCursor(startedAt: AnyColumn, id: AnyColumn, cursor: TelemetryCursor | undefined) {
  return cursor
    ? sql`(${startedAt}, ${id}) < (${new Date(cursor.startedAt)}, ${cursor.id})`
    : undefined;
}

/** Columns of every request row; heavier columns (attempts, sealed error) are read on demand. */
const rowColumns = {
  id: telemetryRequests.id,
  startedAt: telemetryRequests.startedAt,
  endedAt: telemetryRequests.endedAt,
  durationMs: telemetryRequests.durationMs,
  ttftMs: telemetryRequests.ttftMs,
  model: telemetryRequests.model,
  provider: telemetryRequests.provider,
  source: telemetryRequests.source,
  status: telemetryRequests.status,
  stream: telemetryRequests.stream,
  finishReason: telemetryRequests.finishReason,
  inputTokens: telemetryRequests.inputTokens,
  outputTokens: telemetryRequests.outputTokens,
  totalTokens: telemetryRequests.totalTokens,
  reasoningTokens: telemetryRequests.reasoningTokens,
  cacheReadTokens: telemetryRequests.cacheReadTokens,
  cacheWriteTokens: telemetryRequests.cacheWriteTokens,
  cacheWrite1hTokens: telemetryRequests.cacheWrite1hTokens,
  requestedServiceTier: telemetryRequests.requestedServiceTier,
  servedServiceTier: telemetryRequests.servedServiceTier,
  estimatedCost: telemetryRequests.estimatedCost,
  reportedCost: telemetryRequests.reportedCost,
  upstreamInferenceCost: telemetryRequests.upstreamInferenceCost,
  chatId: telemetryRequests.chatId,
  sessionId: telemetryRequests.sessionId,
  lineageKind: telemetryRequests.lineageKind,
  lineageRequestId: telemetryRequests.lineageRequestId,
  lineageDepth: telemetryRequests.lineageDepth,
  changes: telemetryRequests.changes,
  recordsInputs: telemetryRequests.recordsInputs,
  recordsOutputs: telemetryRequests.recordsOutputs,
  attemptCount: sql<number>`jsonb_array_length(${telemetryRequests.attempts})`,
  hasOutput: sql<boolean>`${telemetryRequests.outputNodeId} is not null`,
  sessionKey: telemetrySessions.key,
  inputDepth: telemetryNodes.depth,
};

/** Request rows joined to their session key and input node depth. */
function selectRows(db: Database) {
  return db
    .select(rowColumns)
    .from(telemetryRequests)
    .leftJoin(telemetrySessions, eq(telemetrySessions.id, telemetryRequests.sessionId))
    .leftJoin(telemetryNodes, eq(telemetryNodes.id, telemetryRequests.inputNodeId));
}

function changedFields(changes: TelemetryChanges | null): TelemetryChangedField[] {
  if (!changes) return [];
  const fields: TelemetryChangedField[] = [];
  if (changes.model) fields.push("model");
  if (changes.system) fields.push("system");
  if (changes.toolset) fields.push("toolset");
  if (changes.params) fields.push("params");
  return fields;
}

function usageOf(row: {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite1hTokens: number | null;
}) {
  const usage = {
    ...(row.inputTokens !== null ? { inputTokens: row.inputTokens } : {}),
    ...(row.outputTokens !== null ? { outputTokens: row.outputTokens } : {}),
    ...(row.totalTokens !== null ? { totalTokens: row.totalTokens } : {}),
    ...(row.reasoningTokens !== null ? { reasoningTokens: row.reasoningTokens } : {}),
    ...(row.cacheReadTokens !== null ? { cacheReadTokens: row.cacheReadTokens } : {}),
    ...(row.cacheWriteTokens !== null ? { cacheWriteTokens: row.cacheWriteTokens } : {}),
    ...(row.cacheWrite1hTokens !== null ? { cacheWrite1hTokens: row.cacheWrite1hTokens } : {}),
  };
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** What {@link toRequestRow} reads: a request row with its session key and input depth. */
type RequestRowRecord = Pick<
  TelemetryRequestRow,
  | "id"
  | "startedAt"
  | "endedAt"
  | "durationMs"
  | "ttftMs"
  | "model"
  | "provider"
  | "source"
  | "status"
  | "stream"
  | "finishReason"
  | "inputTokens"
  | "outputTokens"
  | "totalTokens"
  | "reasoningTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "cacheWrite1hTokens"
  | "requestedServiceTier"
  | "servedServiceTier"
  | "estimatedCost"
  | "reportedCost"
  | "upstreamInferenceCost"
  | "chatId"
  | "sessionId"
  | "lineageKind"
  | "lineageRequestId"
  | "lineageDepth"
  | "changes"
  | "recordsInputs"
  | "recordsOutputs"
> & { attemptCount: number; sessionKey: string | null; inputDepth: number | null };

/** The wire row shared by lists, session timelines and the request header. */
export function toRequestRow(row: RequestRowRecord) {
  return {
    id: row.id,
    startedAt: row.startedAt.getTime(),
    endedAt: row.endedAt.getTime(),
    durationMs: row.durationMs,
    ttftMs: nullable(row.ttftMs),
    model: row.model,
    provider: nullable(row.provider),
    source: row.source,
    status: row.status,
    stream: row.stream,
    finishReason: nullable(row.finishReason),
    usage: usageOf(row),
    requestedServiceTier: nullable(row.requestedServiceTier),
    servedServiceTier: nullable(row.servedServiceTier),
    estimatedCost: nullable(row.estimatedCost),
    reportedCost: nullable(row.reportedCost),
    upstreamInferenceCost: nullable(row.upstreamInferenceCost),
    cost: nullable(row.reportedCost ?? row.estimatedCost),
    chatId: nullable(row.chatId),
    sessionId: nullable(row.sessionId),
    sessionKey: nullable(row.sessionKey),
    lineage: {
      kind: row.lineageKind,
      ...(row.lineageRequestId !== null ? { request: row.lineageRequestId } : {}),
      ...(row.lineageDepth !== null ? { depth: row.lineageDepth } : {}),
    },
    changedFields: changedFields(row.changes),
    inputDepth: row.inputDepth ?? 0,
    attemptCount: Number(row.attemptCount),
    recordsInputs: row.recordsInputs,
    recordsOutputs: row.recordsOutputs,
  };
}

type BlobView = TelemetryBlobView;

type BlobRecord = {
  id: string;
  hash: string;
  kind: "message" | "system" | "tool" | "toolset" | "params" | "headers";
  size: number;
  sealedEpoch: number | null;
  sealedRequestId: string | null;
  sealedCapsule: Uint8Array | null;
  sealedEnvelope: Uint8Array | null;
};

function toBlobView(blob: BlobRecord): TelemetryBlobView {
  const sealed =
    blob.sealedEpoch !== null &&
    blob.sealedRequestId !== null &&
    blob.sealedCapsule !== null &&
    blob.sealedEnvelope !== null
      ? {
          epoch: blob.sealedEpoch,
          requestId: blob.sealedRequestId,
          capsule: toBase64Url(blob.sealedCapsule),
          envelope: toBase64Url(blob.sealedEnvelope),
        }
      : undefined;
  return {
    id: blob.id,
    hash: blob.hash,
    kind: blob.kind,
    size: blob.size,
    sealed,
    redacted: sealed === undefined,
  };
}

const blobColumns = {
  id: telemetryBlobs.id,
  hash: telemetryBlobs.hash,
  kind: telemetryBlobs.kind,
  size: telemetryBlobs.size,
  sealedEpoch: telemetryBlobs.sealedEpoch,
  sealedRequestId: telemetryBlobs.sealedRequestId,
  sealedCapsule: telemetryBlobs.sealedCapsule,
  sealedEnvelope: telemetryBlobs.sealedEnvelope,
};

/** Blobs of the workspace by id; ids that were collected or belong elsewhere are absent. */
async function loadBlobs(db: Database, workspaceId: string, ids: Iterable<string | undefined>) {
  const wanted = [...new Set([...ids].filter((id): id is string => id !== undefined))];
  const blobs = new Map<string, BlobView>();
  if (wanted.length === 0) return blobs;
  const rows = await db
    .select(blobColumns)
    .from(telemetryBlobs)
    .where(and(eq(telemetryBlobs.workspaceId, workspaceId), inArray(telemetryBlobs.id, wanted)));
  for (const row of rows) blobs.set(row.id, toBlobView(row));
  return blobs;
}

/** Tool blob ids of each toolset, in request order. */
async function loadToolsets(db: Database, workspaceId: string, toolsets: Iterable<string>) {
  const wanted = [...new Set(toolsets)];
  const members = new Map<string, string[]>();
  if (wanted.length === 0) return members;
  const rows = await db
    .select({ toolsetId: telemetryToolsetTools.toolsetId, toolId: telemetryToolsetTools.toolId })
    .from(telemetryToolsetTools)
    .innerJoin(telemetryBlobs, eq(telemetryBlobs.id, telemetryToolsetTools.toolsetId))
    .where(
      and(
        eq(telemetryBlobs.workspaceId, workspaceId),
        inArray(telemetryToolsetTools.toolsetId, wanted),
      ),
    )
    .orderBy(asc(telemetryToolsetTools.toolsetId), asc(telemetryToolsetTools.position));
  for (const row of rows) {
    const tools = members.get(row.toolsetId);
    if (tools) tools.push(row.toolId);
    else members.set(row.toolsetId, [row.toolId]);
  }
  return members;
}

const notFound = (what: string) =>
  new TRPCError({ code: "NOT_FOUND", message: `${what} not found.` });

/** A session of the workspace the owner may see, or `NOT_FOUND`. */
export async function requireVisibleSession(
  db: Database,
  scope: TelemetryScope,
  sessionId: string,
) {
  const [session] = await db
    .select()
    .from(telemetrySessions)
    .where(
      and(
        eq(telemetrySessions.id, sessionId),
        eq(telemetrySessions.workspaceId, scope.id),
        chatVisible(db, telemetrySessions.chatId, scope),
      ),
    );
  if (!session) throw notFound("Session");
  return session;
}

/** Newest-first request rows, optionally narrowed to a session, status or requested model. */
export async function listRequests(
  db: Database,
  scope: TelemetryScope,
  input: {
    session?: string;
    status?: TelemetryRequestStatus;
    model?: string;
    limit: number;
    cursor?: TelemetryCursor;
  },
) {
  if (input.session !== undefined) await requireVisibleSession(db, scope, input.session);

  const rows = await selectRows(db)
    .where(
      and(
        eq(telemetryRequests.workspaceId, scope.id),
        chatVisible(db, telemetryRequests.chatId, scope),
        input.session !== undefined ? eq(telemetryRequests.sessionId, input.session) : undefined,
        input.status !== undefined ? eq(telemetryRequests.status, input.status) : undefined,
        input.model !== undefined ? eq(telemetryRequests.model, input.model) : undefined,
        afterCursor(telemetryRequests.startedAt, telemetryRequests.id, input.cursor),
      ),
    )
    .orderBy(desc(telemetryRequests.startedAt), desc(telemetryRequests.id))
    .limit(input.limit + 1);

  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    page: page.map(toRequestRow),
    continueCursor:
      rows.length > input.limit && last
        ? { startedAt: last.startedAt.getTime(), id: last.id }
        : null,
  };
}

/** A visible request of the workspace, or `NOT_FOUND`. */
async function requireVisibleRequest(db: Database, scope: TelemetryScope, requestId: string) {
  const [row] = await db
    .select({
      ...getTableColumns(telemetryRequests),
      attemptCount: rowColumns.attemptCount,
      sessionKey: telemetrySessions.key,
      sessionParentKey: telemetrySessions.parentKey,
      inputDepth: telemetryNodes.depth,
    })
    .from(telemetryRequests)
    .leftJoin(telemetrySessions, eq(telemetrySessions.id, telemetryRequests.sessionId))
    .leftJoin(telemetryNodes, eq(telemetryNodes.id, telemetryRequests.inputNodeId))
    .where(
      and(
        eq(telemetryRequests.id, requestId),
        eq(telemetryRequests.workspaceId, scope.id),
        chatVisible(db, telemetryRequests.chatId, scope),
      ),
    );
  if (!row) throw notFound("Request");
  return row;
}

/** The depth facts a request needs from its lineage parent. */
async function lineageParent(db: Database, scope: TelemetryScope, parentId: string | null) {
  if (parentId === null) return null;
  const parentInput = db
    .select({ id: telemetryNodes.id, depth: telemetryNodes.depth })
    .from(telemetryNodes)
    .as("parent_input");
  const [parent] = await db
    .select({
      id: telemetryRequests.id,
      startedAt: telemetryRequests.startedAt,
      model: telemetryRequests.model,
      status: telemetryRequests.status,
      inputDepth: parentInput.depth,
      hasOutput: sql<boolean>`${telemetryRequests.outputNodeId} is not null`,
      visible: sql<boolean>`${chatVisible(db, telemetryRequests.chatId, scope)}`,
    })
    .from(telemetryRequests)
    .leftJoin(parentInput, eq(parentInput.id, telemetryRequests.inputNodeId))
    .where(and(eq(telemetryRequests.id, parentId), eq(telemetryRequests.workspaceId, scope.id)));
  return parent ?? null;
}

/**
 * One request with its configuration blobs, tools, output node and the differences from the
 * previous request in its session resolved to before/after blobs. Sealed fields stay sealed.
 */
export async function getRequest(db: Database, scope: TelemetryScope, requestId: string) {
  const row = await requireVisibleRequest(db, scope, requestId);
  const parent = await lineageParent(db, scope, row.lineageRequestId);
  const parentInfo: LineageParent | null = parent
    ? { inputDepth: parent.inputDepth ?? 0, hasOutput: parent.hasOutput }
    : null;
  const lineage = toRequestRow(row).lineage;

  const changes = row.changes;
  const toolsets = [row.toolsetBlobId, changes?.toolset?.from, changes?.toolset?.to].filter(
    (id): id is string => typeof id === "string",
  );
  const members = await loadToolsets(db, scope.id, toolsets);

  const [outputNode] = row.outputNodeId
    ? await db
        .select({
          id: telemetryNodes.id,
          depth: telemetryNodes.depth,
          origin: telemetryNodes.origin,
          blobId: telemetryNodes.blobId,
        })
        .from(telemetryNodes)
        .where(
          and(eq(telemetryNodes.id, row.outputNodeId), eq(telemetryNodes.workspaceId, scope.id)),
        )
    : [];

  const blobs = await loadBlobs(db, scope.id, [
    row.systemBlobId ?? undefined,
    row.paramsBlobId ?? undefined,
    row.headersBlobId ?? undefined,
    outputNode?.blobId,
    changes?.system?.from,
    changes?.system?.to,
    changes?.params?.from,
    changes?.params?.to,
    ...[...members.values()].flat(),
  ]);

  const blob = (id: string | null | undefined) => (id ? (blobs.get(id) ?? null) : null);
  const tools = (toolset: string | null | undefined) =>
    (toolset ? (members.get(toolset) ?? []) : []).flatMap((id) => blobs.get(id) ?? []);
  const change = (value: { from?: string; to?: string } | undefined) =>
    value ? { from: blob(value.from), to: blob(value.to) } : undefined;

  const output = outputNode && blob(outputNode.blobId);
  return {
    request: {
      ...toRequestRow(row),
      workspace: row.workspaceId,
      requestId: row.requestId,
      canceled: row.canceled,
      generationMs: nullable(row.generationMs),
      providerGenerationId: nullable(row.providerGenerationId),
      attempts: row.attempts as StoredTelemetryAttempt[],
      sealedError:
        row.sealedErrorEpoch !== null && row.sealedErrorCapsule && row.sealedErrorEnvelope
          ? {
              epoch: row.sealedErrorEpoch,
              requestId: row.requestId,
              capsule: toBase64Url(row.sealedErrorCapsule),
              envelope: toBase64Url(row.sealedErrorEnvelope),
            }
          : undefined,
    },
    session: row.sessionId
      ? { id: row.sessionId, key: row.sessionKey ?? "", parentKey: nullable(row.sessionParentKey) }
      : null,
    related: parent?.visible
      ? {
          id: parent.id,
          startedAt: parent.startedAt.getTime(),
          model: parent.model,
          status: parent.status,
        }
      : null,
    /** Messages deeper than this depth are new in this request. */
    prefixDepth: sharedPrefixDepth(lineage, parentInfo),
    system: blob(row.systemBlobId),
    params: blob(row.paramsBlobId),
    headers: blob(row.headersBlobId),
    tools: tools(row.toolsetBlobId),
    output:
      outputNode && output
        ? { id: outputNode.id, depth: outputNode.depth, origin: outputNode.origin, message: output }
        : null,
    changes: changes
      ? {
          previous: changes.previous,
          model: changes.model,
          system: change(changes.system),
          params: change(changes.params),
          tools: changes.toolset
            ? { from: tools(changes.toolset.from), to: tools(changes.toolset.to) }
            : undefined,
        }
      : null,
  };
}

type ChainRow = {
  id: string;
  parent_id: string | null;
  depth: number;
  origin: "input" | "output";
  blob_id: string;
  hash: string;
  kind: BlobRecord["kind"];
  size: number;
  sealed_epoch: number | null;
  sealed_request_id: string | null;
  sealed_capsule: Uint8Array | null;
  sealed_envelope: Uint8Array | null;
};

/**
 * The request's input chain, one page at a time, oldest-first within the page. Without `cursor`
 * the page ends at the request's last client message; with the previous page's `nextCursor` it
 * ends at that node, which must lie on this request's own chain (a cursor naming another branch
 * is rejected). One recursive CTE walks from the leaf and stops once the page is covered.
 */
export async function getRequestMessages(
  db: Database,
  scope: TelemetryScope,
  input: { request: string; cursor?: string; limit: number },
) {
  const row = await requireVisibleRequest(db, scope, input.request);
  const leaf = row.inputNodeId;
  const total = row.inputDepth ?? 0;
  const limit = Math.min(Math.max(input.limit, 1), MAX_TELEMETRY_MESSAGE_PAGE);

  const parent = await lineageParent(db, scope, row.lineageRequestId);
  const prefixDepth = sharedPrefixDepth(
    toRequestRow(row).lineage,
    parent ? { inputDepth: parent.inputDepth ?? 0, hasOutput: parent.hasOutput } : null,
  );

  if (leaf === null) {
    if (input.cursor !== undefined) throw invalidCursor();
    return { nodes: [], prefixDepth, total, more: false, nextCursor: undefined };
  }

  const anchor =
    input.cursor !== undefined
      ? sql`(select n.depth from telemetry_nodes n where n.id = ${input.cursor} and n.workspace_id = ${scope.id})`
      : sql`${total}::int`;
  const rows = await db.execute<ChainRow>(sql`
    with recursive chain as (
      select n.id, n.parent_id, n.blob_id, n.depth, n.origin
      from telemetry_nodes n
      where n.id = ${leaf} and n.workspace_id = ${scope.id}
      union all
      select p.id, p.parent_id, p.blob_id, p.depth, p.origin
      from telemetry_nodes p
      join chain c on p.id = c.parent_id
      where p.workspace_id = ${scope.id} and c.depth > ${anchor} - ${limit}::int
    )
    select c.id, c.parent_id, c.depth, c.origin, c.blob_id,
      b.hash, b.kind, b.size, b.sealed_epoch, b.sealed_request_id, b.sealed_capsule, b.sealed_envelope
    from chain c
    join telemetry_blobs b on b.id = c.blob_id
    where c.depth <= ${anchor} and c.depth > ${anchor} - ${limit}::int
    order by c.depth
  `);

  // The newest node of the page is the cursor itself (or the leaf): anything else means the
  // cursor is not an ancestor of this request's input.
  const newest = rows.at(-1);
  if (!newest || newest.id !== (input.cursor ?? leaf)) {
    if (input.cursor !== undefined) throw invalidCursor();
    return { nodes: [], prefixDepth, total, more: false, nextCursor: undefined };
  }

  const oldest = rows[0]!;
  return {
    nodes: rows.map((node) => ({
      id: node.id,
      depth: Number(node.depth),
      origin: node.origin,
      isNew: Number(node.depth) > prefixDepth,
      message: toBlobView({
        id: node.blob_id,
        hash: node.hash,
        kind: node.kind,
        size: node.size,
        sealedEpoch: node.sealed_epoch,
        sealedRequestId: node.sealed_request_id,
        sealedCapsule: node.sealed_capsule,
        sealedEnvelope: node.sealed_envelope,
      }),
    })),
    prefixDepth,
    total,
    more: oldest.parent_id !== null,
    nextCursor: nullable(oldest.parent_id),
  };
}

function invalidCursor() {
  return new TRPCError({ code: "BAD_REQUEST", message: "Invalid message cursor." });
}

type SessionListRow = {
  id: string;
  key: string;
  parent_key: string | null;
  chat_id: string | null;
  started_ms: number;
  last_ms: number | null;
  n: number;
};

/** Newest-first sessions with their latest request time and a capped request count. */
export async function listSessions(
  db: Database,
  scope: TelemetryScope,
  input: { limit: number; cursor?: TelemetryCursor },
) {
  const cursor = afterCursor(telemetrySessions.startedAt, telemetrySessions.id, input.cursor);
  // Table names stay unaliased: `chatVisible` and `afterCursor` render qualified column names.
  const rows = await db.execute<SessionListRow>(sql`
    select telemetry_sessions.id, telemetry_sessions.key, telemetry_sessions.parent_key,
      telemetry_sessions.chat_id,
      floor(extract(epoch from telemetry_sessions.started_at) * 1000)::float8 as started_ms,
      floor(extract(epoch from agg.last_at) * 1000)::float8 as last_ms,
      coalesce(agg.n, 0)::int as n
    from telemetry_sessions
    left join lateral (
      select max(t.started_at) as last_at, count(*) as n
      from (
        select r.started_at
        from telemetry_requests r
        where r.session_id = telemetry_sessions.id
        order by r.started_at desc, r.id desc
        limit ${SESSION_REQUEST_SCAN + 1}
      ) t
    ) agg on true
    where telemetry_sessions.workspace_id = ${scope.id}
      and ${chatVisible(db, telemetrySessions.chatId, scope)}
      ${cursor ? sql`and ${cursor}` : sql``}
    order by telemetry_sessions.started_at desc, telemetry_sessions.id desc
    limit ${input.limit + 1}
  `);

  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    page: page.map((session) => ({
      id: session.id,
      key: session.key,
      parentKey: nullable(session.parent_key),
      chatId: nullable(session.chat_id),
      startedAt: Number(session.started_ms),
      lastRequestAt: Number(session.last_ms ?? session.started_ms),
      requestCount: Math.min(Number(session.n), SESSION_REQUEST_SCAN),
      requestCountCapped: Number(session.n) > SESSION_REQUEST_SCAN,
    })),
    continueCursor:
      rows.length > input.limit && last
        ? { startedAt: Number(last.started_ms), id: last.id }
        : null,
  };
}

/**
 * A session's chronological timeline and branch lanes over its newest `limit` requests, with its
 * parent and child sessions (subagents). Only what the owner may see is returned.
 */
export async function getSession(
  db: Database,
  scope: TelemetryScope,
  input: { session: string; limit: number },
) {
  const session = await requireVisibleSession(db, scope, input.session);

  const newest = await selectRows(db)
    .where(
      and(
        eq(telemetryRequests.sessionId, session.id),
        eq(telemetryRequests.workspaceId, scope.id),
        chatVisible(db, telemetryRequests.chatId, scope),
      ),
    )
    .orderBy(desc(telemetryRequests.startedAt), desc(telemetryRequests.id))
    .limit(input.limit + 1);
  const window = newest.slice(0, input.limit).reverse();
  const inWindow = new Map(window.map((request) => [request.id, request]));

  // Parents outside the window still tell how much of the chain a request shared.
  const parents = new Map<string, LineageParent>(
    window.map((request) => [
      request.id,
      { inputDepth: request.inputDepth ?? 0, hasOutput: request.hasOutput },
    ]),
  );
  const outside = [
    ...new Set(
      window.flatMap((request) =>
        request.lineageRequestId && !parents.has(request.lineageRequestId)
          ? [request.lineageRequestId]
          : [],
      ),
    ),
  ];
  if (outside.length > 0) {
    const found = await db
      .select({
        id: telemetryRequests.id,
        inputDepth: telemetryNodes.depth,
        hasOutput: rowColumns.hasOutput,
      })
      .from(telemetryRequests)
      .leftJoin(telemetryNodes, eq(telemetryNodes.id, telemetryRequests.inputNodeId))
      .where(
        and(eq(telemetryRequests.workspaceId, scope.id), inArray(telemetryRequests.id, outside)),
      );
    for (const parent of found) {
      parents.set(parent.id, { inputDepth: parent.inputDepth ?? 0, hasOutput: parent.hasOutput });
    }
  }

  const timeline = window.map((request) => {
    const row = toRequestRow(request);
    const parent = request.lineageRequestId
      ? (parents.get(request.lineageRequestId) ?? null)
      : null;
    const prefixDepth = sharedPrefixDepth(row.lineage, parent);
    return { ...row, prefixDepth, newMessages: Math.max(0, row.inputDepth - prefixDepth) };
  });

  const lanes = buildBranchLanes(
    timeline.map((entry) => ({
      id: entry.id,
      lineage: entry.lineage,
      forkDepth: entry.prefixDepth,
    })),
  );

  const [parentSession] = session.parentKey
    ? await db
        .select({ id: telemetrySessions.id, key: telemetrySessions.key })
        .from(telemetrySessions)
        .where(
          and(
            eq(telemetrySessions.workspaceId, scope.id),
            eq(telemetrySessions.key, session.parentKey),
            chatVisible(db, telemetrySessions.chatId, scope),
          ),
        )
    : [];
  const children = await db
    .select({ id: telemetrySessions.id, key: telemetrySessions.key })
    .from(telemetrySessions)
    .where(
      and(
        eq(telemetrySessions.workspaceId, scope.id),
        eq(telemetrySessions.parentKey, session.key),
        chatVisible(db, telemetrySessions.chatId, scope),
      ),
    )
    .orderBy(asc(telemetrySessions.startedAt), asc(telemetrySessions.id))
    .limit(25);

  return {
    session: {
      id: session.id,
      key: session.key,
      parentKey: nullable(session.parentKey),
      chatId: nullable(session.chatId),
      startedAt: session.startedAt.getTime(),
    },
    parentSession: parentSession ?? null,
    children,
    requests: timeline,
    lanes,
    truncated: newest.length > input.limit,
  };
}

/** Workspace aggregates for requests since `since` (epoch ms); owner-visible requests only. */
export async function getSummary(db: Database, scope: TelemetryScope, since: number) {
  const where = and(
    eq(telemetryRequests.workspaceId, scope.id),
    gte(telemetryRequests.startedAt, new Date(since)),
    chatVisible(db, telemetryRequests.chatId, scope),
  );
  const tokens = sql`coalesce(${telemetryRequests.totalTokens}, coalesce(${telemetryRequests.inputTokens}, 0) + coalesce(${telemetryRequests.outputTokens}, 0))`;

  const [totals, topModels] = await Promise.all([
    db
      .select({
        requests: sql<number>`count(*)::int`,
        errors: sql<number>`(count(*) filter (where ${telemetryRequests.status} = 'error'))::int`,
        aborted: sql<number>`(count(*) filter (where ${telemetryRequests.status} = 'aborted'))::int`,
        inputTokens: sql<number>`coalesce(sum(${telemetryRequests.inputTokens}), 0)::float8`,
        outputTokens: sql<number>`coalesce(sum(${telemetryRequests.outputTokens}), 0)::float8`,
        totalTokens: sql<number>`coalesce(sum(${tokens}), 0)::float8`,
        durationP50: sql<
          number | null
        >`percentile_disc(0.5) within group (order by ${telemetryRequests.durationMs})`,
        durationP95: sql<
          number | null
        >`percentile_disc(0.95) within group (order by ${telemetryRequests.durationMs})`,
        ttftP50: sql<
          number | null
        >`percentile_disc(0.5) within group (order by ${telemetryRequests.ttftMs})`,
        ttftP95: sql<
          number | null
        >`percentile_disc(0.95) within group (order by ${telemetryRequests.ttftMs})`,
      })
      .from(telemetryRequests)
      .where(where),
    db
      .select({
        model: telemetryRequests.model,
        requests: sql<number>`count(*)::int`,
        totalTokens: sql<number>`coalesce(sum(${tokens}), 0)::float8`,
      })
      .from(telemetryRequests)
      .where(where)
      .groupBy(telemetryRequests.model)
      .orderBy(
        desc(sql`count(*)`),
        desc(sql`coalesce(sum(${tokens}), 0)`),
        asc(telemetryRequests.model),
      )
      .limit(SUMMARY_TOP_MODELS),
  ]);

  const row = totals[0]!;
  return {
    requests: row.requests,
    errors: row.errors,
    aborted: row.aborted,
    errorRate: row.requests === 0 ? 0 : row.errors / row.requests,
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    totalTokens: Number(row.totalTokens),
    durationP50: nullable(row.durationP50),
    durationP95: nullable(row.durationP95),
    ttftP50: nullable(row.ttftP50),
    ttftP95: nullable(row.ttftP95),
    topModels: topModels.map((model) => ({
      model: model.model,
      requests: model.requests,
      totalTokens: Number(model.totalTokens),
    })),
  };
}
