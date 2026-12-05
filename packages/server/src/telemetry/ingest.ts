import type {
  StoredTelemetryAttempt,
  TelemetryBlobKind,
  TelemetryChanges,
  TelemetryLineage,
  TelemetryRequestStatus,
  TelemetrySource,
  TelemetryUsage,
} from "contracts/telemetry/telemetry";
import { type SQL, sql } from "drizzle-orm";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { telemetryRequests } from "platform/db/schema/telemetry";
import { enqueue, type Transaction } from "platform/jobs/enqueue";
import type { Database } from "platform/ports/types";
import { DELIVER_TELEMETRY_JOB } from "./export";
import { lockTelemetryWrites } from "./gc";

/** A fingerprinted value of one request. `canonical` is set only when its content is recorded. */
export type PreparedBlob = {
  hash: string;
  kind: TelemetryBlobKind;
  /** UTF-8 bytes of the canonical JSON. */
  size: number;
  /** Canonical JSON to seal; absent when content recording is off for this blob. */
  canonical?: string;
  /** Sealed together with the content, never stored on its own. */
  meta?: unknown;
};

/** Sealed columns of a blob or request error: one capsule per request, repeated on each object. */
export type SealedColumns = {
  epoch: number;
  requestId: string;
  capsule: Uint8Array;
  envelope: Uint8Array;
};

/** Everything one finished request stores, computed in memory before the transaction. */
export type CapturedRequest = {
  workspaceId: string;
  requestId: string;
  source: TelemetrySource;
  apiKeyId?: string;
  userId: string;
  chatId?: string;
  session?: { key: string; parentKey?: string };
  model: string;
  provider?: string;
  credentialId?: string;
  stream: boolean;
  status: TelemetryRequestStatus;
  canceled: boolean;
  startedAt: number;
  endedAt: number;
  ttftMs?: number;
  generationMs?: number;
  finishReason?: string;
  usage?: TelemetryUsage;
  requestedServiceTier?: string;
  servedServiceTier?: string;
  estimatedCost?: number;
  reportedCost?: number;
  upstreamInferenceCost?: number;
  providerGenerationId?: string;
  attempts: StoredTelemetryAttempt[];
  sealedError?: SealedColumns;
  system?: PreparedBlob;
  params: PreparedBlob;
  headers?: PreparedBlob;
  tools: PreparedBlob[];
  /** Ordered tool hashes; set when the request declared tools. */
  toolset?: PreparedBlob;
  /** Conversation messages and their chained node hashes (`nodeHashes[i]` is depth `i + 1`). */
  messages: PreparedBlob[];
  nodeHashes: string[];
  output?: { blob: PreparedBlob; nodeHash: string };
  recordsInputs: boolean;
  recordsOutputs: boolean;
};

/** What the ingest wrote and which deliveries follow it. */
export type IngestResult = {
  /** Row id of the request; absent when `(workspace, request_id)` already existed. */
  request?: string;
  /** A metadata export job was enqueued (wake the runners after commit). */
  enqueued: boolean;
  /** Some enabled destination takes content from the capturing request's memory. */
  contentExport: boolean;
};

/** Seals the content of one pending blob to the owner key, or `undefined` without a key. */
export type BlobSealer = (blob: PreparedBlob) => Promise<SealedColumns | undefined>;

/** Whole-transaction attempts: a parallel capture of the same prefix can win a node race. */
const INGEST_ATTEMPTS = 3;

/** Row sets travel as one JSON text parameter (`::text::jsonb`, see `src/usage/pricing.ts`). */
function jsonRows(rows: unknown): SQL {
  return sql`${JSON.stringify(rows)}::text::jsonb`;
}

/**
 * Store one finished request in one transaction: missing blobs (and content upgrades of
 * fingerprint-only blobs), toolset membership, the conversation suffix that is not stored yet,
 * the session, lineage, changes and the request row, plus the metadata export job.
 *
 * Existing blobs and nodes are read first, outside the transaction, so content is sealed only
 * for blobs that need it and no sealing runs while the transaction holds locks. A parallel
 * capture (or the garbage collector, before the transaction takes its shared lock) can change
 * those rows in between; every such race ends in a failed statement (a node insert that lost to
 * another, or a foreign key to a swept row), and the whole ingest is retried from the read. Once
 * the lock is held, no collection can delete what this capture links until it commits.
 */
export async function ingestRequest(
  db: Database,
  request: CapturedRequest,
  seal: BlobSealer,
): Promise<IngestResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ingestOnce(db, request, seal);
    } catch (error) {
      if (attempt >= INGEST_ATTEMPTS) throw error;
    }
  }
}

async function ingestOnce(
  db: Database,
  request: CapturedRequest,
  seal: BlobSealer,
): Promise<IngestResult> {
  const { workspaceId } = request;
  const blobs = new Map<string, PreparedBlob>();
  for (const blob of [
    request.system,
    request.params,
    request.headers,
    ...request.tools,
    request.toolset,
    ...request.messages,
    request.output?.blob,
  ]) {
    if (blob && !blobs.has(blob.hash)) blobs.set(blob.hash, blob);
  }
  const nodeHashes = request.output
    ? [...request.nodeHashes, request.output.nodeHash]
    : request.nodeHashes;

  const [storedBlobs, storedNodes] = await Promise.all([
    db.execute<{ hash: string; id: string; recorded: boolean }>(sql`
      select hash, id, sealed_epoch is not null as recorded from telemetry_blobs
      where workspace_id = ${workspaceId}
        and hash in (select jsonb_array_elements_text(${jsonRows([...blobs.keys()])}))
    `),
    nodeHashes.length > 0
      ? db.execute<{ hash: string; id: string }>(sql`
          select hash, id from telemetry_nodes
          where workspace_id = ${workspaceId}
            and hash in (select jsonb_array_elements_text(${jsonRows(nodeHashes)}))
        `)
      : [],
  ]);

  const blobIds = new Map<string, string>();
  const pending: PreparedBlob[] = [];
  const recorded = new Map(storedBlobs.map((row) => [row.hash, row]));
  for (const blob of blobs.values()) {
    const stored = recorded.get(blob.hash);
    if (stored) blobIds.set(blob.hash, stored.id);
    // Content only ever upgrades a blob stored as a fingerprint.
    if (!stored || (!stored.recorded && blob.canonical !== undefined)) pending.push(blob);
  }
  const sealed = await Promise.all(
    pending.map(async (blob) => {
      const columns = blob.canonical === undefined ? undefined : await seal(blob);
      return {
        id: blobIds.get(blob.hash) ?? newId(),
        hash: blob.hash,
        kind: blob.kind,
        size: blob.size,
        epoch: columns?.epoch ?? null,
        request_id: columns?.requestId ?? null,
        capsule: columns ? Buffer.from(columns.capsule).toString("base64") : null,
        envelope: columns ? Buffer.from(columns.envelope).toString("base64") : null,
      };
    }),
  );
  // Fingerprints that still have no content need no write.
  const writes = sealed.filter((row) => row.epoch !== null || !blobIds.has(row.hash));

  const nodeIds = new Map(storedNodes.map((row) => [row.hash, row.id]));
  // Nodes are inserted only below their parent, so stored chain nodes always form a prefix.
  let prefixDepth = 0;
  while (prefixDepth < request.nodeHashes.length && nodeIds.has(request.nodeHashes[prefixDepth]!)) {
    prefixDepth++;
  }
  const prefixId = prefixDepth > 0 ? nodeIds.get(request.nodeHashes[prefixDepth - 1]!) : undefined;

  return await db.transaction(async (tx) => {
    await lockTelemetryWrites(tx, workspaceId);
    if (writes.length > 0) {
      const rows = await tx.execute<{ id: string; hash: string }>(sql`
        insert into telemetry_blobs (
          id, workspace_id, hash, kind, size,
          sealed_epoch, sealed_request_id, sealed_capsule, sealed_envelope
        )
        select r.id, ${workspaceId}, r.hash, r.kind, r.size, r.epoch, r.request_id,
          decode(r.capsule, 'base64'), decode(r.envelope, 'base64')
        from jsonb_to_recordset(${jsonRows(writes)}) as r(
          id text, hash text, kind text, size integer,
          epoch integer, request_id text, capsule text, envelope text
        )
        order by r.hash
        on conflict (workspace_id, hash) do update set
          sealed_epoch = coalesce(telemetry_blobs.sealed_epoch, excluded.sealed_epoch),
          sealed_request_id = coalesce(telemetry_blobs.sealed_request_id, excluded.sealed_request_id),
          sealed_capsule = coalesce(telemetry_blobs.sealed_capsule, excluded.sealed_capsule),
          sealed_envelope = coalesce(telemetry_blobs.sealed_envelope, excluded.sealed_envelope)
        returning id, hash
      `);
      for (const row of rows) blobIds.set(row.hash, row.id);
    }
    const blobId = (blob: PreparedBlob | undefined) => {
      if (!blob) return null;
      const id = blobIds.get(blob.hash);
      if (!id) throw new Error("Telemetry blob was not stored.");
      return id;
    };

    const toolsetId = blobId(request.toolset);
    if (toolsetId && !recorded.has(request.toolset!.hash)) {
      // Membership is written once, with the toolset; a racing writer wrote the same rows.
      await tx.execute(sql`
        insert into telemetry_toolset_tools (toolset_id, position, tool_id)
        select ${toolsetId}, t.position - 1, t.tool_id
        from jsonb_array_elements_text(${jsonRows(request.tools.map((tool) => blobId(tool)))})
          with ordinality as t(tool_id, position)
        on conflict do nothing
      `);
    }

    const sessionId = request.session
      ? await upsertSession(tx, request, request.session)
      : undefined;

    const startedAt = new Date(request.startedAt).toISOString();
    const [context] = await tx.execute<{
      key_ok: boolean;
      chat_ok: boolean;
      previous_id: string | null;
      previous_model: string | null;
      previous_system: string | null;
      previous_toolset: string | null;
      previous_params: string | null;
      session_has_requests: boolean;
      input_match_id: string | null;
      input_match_output: string | null;
      output_match_id: string | null;
      prefix_has_child: boolean;
      metadata_export: boolean;
      content_export: boolean;
    }>(sql`
      select
        ${request.apiKeyId ?? null}::text is null or exists (
          select 1 from api_keys where id = ${request.apiKeyId ?? null} and workspace_id = ${workspaceId}
        ) as key_ok,
        ${request.chatId ?? null}::text is null or exists (
          select 1 from chats where id = ${request.chatId ?? null} and workspace_id = ${workspaceId}
        ) as chat_ok,
        previous.id as previous_id,
        previous.model as previous_model,
        previous.system_blob_id as previous_system,
        previous.toolset_blob_id as previous_toolset,
        previous.params_blob_id as previous_params,
        exists (
          select 1 from telemetry_requests where session_id = ${sessionId ?? null}::text
        ) as session_has_requests,
        input_match.id as input_match_id,
        input_match.output_node_id as input_match_output,
        output_match.id as output_match_id,
        exists (
          select 1 from telemetry_nodes where parent_id = ${prefixId ?? null}::text
        ) as prefix_has_child,
        exists (
          select 1 from telemetry_destinations
          where workspace_id = ${workspaceId} and enabled and privacy_mode
        ) as metadata_export,
        exists (
          select 1 from telemetry_destinations
          where workspace_id = ${workspaceId} and enabled and not privacy_mode
        ) as content_export
      from (select 1) as one
      left join lateral (
        select id, model, system_blob_id, toolset_blob_id, params_blob_id
        from telemetry_requests
        where session_id = ${sessionId ?? null}::text and started_at <= ${startedAt}::timestamptz
        order by started_at desc, id desc
        limit 1
      ) as previous on true
      left join lateral (
        select id, output_node_id from telemetry_requests
        where workspace_id = ${workspaceId} and input_node_id = ${prefixId ?? null}::text
        order by coalesce(session_id = ${sessionId ?? null}::text, false) desc, started_at desc, id desc
        limit 1
      ) as input_match on true
      left join lateral (
        select id from telemetry_requests
        where workspace_id = ${workspaceId} and output_node_id = ${prefixId ?? null}::text
        order by coalesce(session_id = ${sessionId ?? null}::text, false) desc, started_at desc, id desc
        limit 1
      ) as output_match on true
    `);
    // Server-derived attribution, re-checked against the owning rows so a bug elsewhere can never
    // file a request under another workspace's key or chat.
    if (!context?.key_ok || !context.chat_ok) throw new Error("Telemetry attribution mismatch.");

    const newNodes: Array<{
      id: string;
      hash: string;
      parent_id: string | null;
      blob_id: string;
      depth: number;
      origin: "input" | "output";
    }> = [];
    let parent = prefixId ?? null;
    for (let index = prefixDepth; index < request.nodeHashes.length; index++) {
      const id = newId();
      newNodes.push({
        id,
        hash: request.nodeHashes[index]!,
        parent_id: parent,
        blob_id: blobId(request.messages[index])!,
        depth: index + 1,
        origin: "input",
      });
      nodeIds.set(request.nodeHashes[index]!, id);
      parent = id;
    }
    const inputId = request.nodeHashes.length > 0 ? parent : null;
    let outputId: string | null = null;
    if (request.output) {
      outputId = nodeIds.get(request.output.nodeHash) ?? null;
      if (!outputId) {
        outputId = newId();
        newNodes.push({
          id: outputId,
          hash: request.output.nodeHash,
          parent_id: inputId,
          blob_id: blobId(request.output.blob)!,
          depth: request.nodeHashes.length + 1,
          origin: "output",
        });
      }
    }
    if (newNodes.length > 0) {
      const inserted = await tx.execute<{ id: string }>(sql`
        insert into telemetry_nodes (id, workspace_id, hash, parent_id, blob_id, depth, origin)
        select r.id, ${workspaceId}, r.hash, r.parent_id, r.blob_id, r.depth, r.origin
        from jsonb_to_recordset(${jsonRows(newNodes)}) as r(
          id text, hash text, parent_id text, blob_id text, depth integer, origin text
        )
        order by r.depth
        on conflict (workspace_id, hash) do nothing
        returning id
      `);
      // A parallel capture stored one of these first: our ids are not the stored ones.
      if (inserted.length !== newNodes.length) throw new Error("Telemetry node race.");
    }

    const prefix = prefixId ? { id: prefixId, depth: prefixDepth } : undefined;
    const lineage = classifyLineage({
      hasInput: inputId !== null,
      prefix,
      atLeaf: prefix !== undefined && prefixDepth === request.nodeHashes.length,
      // Only the first inserted node can join stored history.
      forked:
        prefix !== undefined && prefixDepth < request.nodeHashes.length && context.prefix_has_child,
      sessionHasRequests: context.session_has_requests,
      previous: context.previous_id ?? undefined,
      inputMatch: context.input_match_id
        ? { id: context.input_match_id, hasOutput: context.input_match_output !== null }
        : undefined,
      outputMatch: context.output_match_id ?? undefined,
    });
    const systemBlobId = blobId(request.system);
    const paramsBlobId = blobId(request.params);
    const changes = classifyChanges(
      context.previous_id
        ? {
            id: context.previous_id,
            model: context.previous_model!,
            system: context.previous_system,
            toolset: context.previous_toolset,
            params: context.previous_params,
          }
        : undefined,
      { model: request.model, system: systemBlobId, toolset: toolsetId, params: paramsBlobId },
    );

    const [row] = await tx
      .insert(telemetryRequests)
      .values({
        id: newId(),
        workspaceId,
        requestId: request.requestId,
        source: request.source,
        apiKeyId: request.apiKeyId ?? null,
        userId: request.userId,
        chatId: request.chatId ?? null,
        sessionId: sessionId ?? null,
        model: request.model,
        provider: request.provider ?? null,
        credentialId: request.credentialId ?? null,
        stream: request.stream,
        status: request.status,
        canceled: request.canceled,
        startedAt: new Date(request.startedAt),
        endedAt: new Date(request.endedAt),
        durationMs: Math.max(0, request.endedAt - request.startedAt),
        ttftMs: request.ttftMs ?? null,
        generationMs: request.generationMs ?? null,
        finishReason: request.finishReason ?? null,
        inputTokens: request.usage?.inputTokens ?? null,
        outputTokens: request.usage?.outputTokens ?? null,
        totalTokens: request.usage?.totalTokens ?? null,
        reasoningTokens: request.usage?.reasoningTokens ?? null,
        cacheReadTokens: request.usage?.cacheReadTokens ?? null,
        cacheWriteTokens: request.usage?.cacheWriteTokens ?? null,
        cacheWrite1hTokens: request.usage?.cacheWrite1hTokens ?? null,
        requestedServiceTier: request.requestedServiceTier ?? null,
        servedServiceTier: request.servedServiceTier ?? null,
        estimatedCost: request.estimatedCost ?? null,
        reportedCost: request.reportedCost ?? null,
        upstreamInferenceCost: request.upstreamInferenceCost ?? null,
        providerGenerationId: request.providerGenerationId ?? null,
        sealedErrorEpoch: request.sealedError?.epoch ?? null,
        sealedErrorCapsule: request.sealedError ? toBuffer(request.sealedError.capsule) : null,
        sealedErrorEnvelope: request.sealedError ? toBuffer(request.sealedError.envelope) : null,
        attempts: request.attempts,
        inputNodeId: inputId,
        outputNodeId: outputId,
        systemBlobId,
        toolsetBlobId: toolsetId,
        paramsBlobId,
        headersBlobId: blobId(request.headers),
        recordsInputs: request.recordsInputs,
        recordsOutputs: request.recordsOutputs,
        lineageKind: lineage.kind,
        lineageRequestId: lineage.request ?? null,
        lineageDepth: lineage.depth ?? null,
        changes: changes ?? null,
      })
      .onConflictDoNothing({
        target: [telemetryRequests.workspaceId, telemetryRequests.requestId],
      })
      .returning({ id: telemetryRequests.id });
    if (!row) return { enqueued: false, contentExport: false };

    const enqueued =
      context.metadata_export &&
      (await enqueue(tx, { type: DELIVER_TELEMETRY_JOB, payload: { request: row.id } })) !== null;
    return { request: row.id, enqueued, contentExport: context.content_export };
  });
}

/** The session row for `key`, created on first use. */
async function upsertSession(
  tx: Transaction,
  request: CapturedRequest,
  session: { key: string; parentKey?: string },
): Promise<string> {
  const select = sql`
    select id from telemetry_sessions
    where workspace_id = ${request.workspaceId} and key = ${session.key}
  `;
  const [row] = await tx.execute<{ id: string }>(sql`
    with found as (${select}),
    inserted as (
      insert into telemetry_sessions (id, workspace_id, key, parent_key, chat_id, started_at)
      select ${newId()}, ${request.workspaceId}, ${session.key}, ${session.parentKey ?? null},
        ${request.chatId ?? null}, ${new Date(request.startedAt).toISOString()}::timestamptz
      where not exists (select 1 from found)
      on conflict (workspace_id, key) do nothing
      returning id
    )
    select id from found union all select id from inserted
  `);
  if (row) return row.id;
  // A parallel capture created it after this statement's snapshot; it is committed now.
  const [raced] = await tx.execute<{ id: string }>(select);
  if (!raced) throw new Error("Telemetry session was not stored.");
  return raced.id;
}

/**
 * Relate a request's conversation to earlier requests. `prefix` is the deepest chain node that
 * existed before this request stored its own, so it marks where the conversation rejoined stored
 * history; the matches are the latest requests (same session first) whose input or output is it.
 */
export function classifyLineage(input: {
  hasInput: boolean;
  prefix?: { id: string; depth: number };
  /** The whole input chain was already stored. */
  atLeaf: boolean;
  /** The request's first new node joined `prefix` while it already had another child. */
  forked: boolean;
  sessionHasRequests: boolean;
  /** Latest earlier request in the session. */
  previous?: string;
  inputMatch?: { id: string; hasOutput: boolean };
  outputMatch?: string;
}): TelemetryLineage {
  if (!input.hasInput) return { kind: "root" };
  const { prefix } = input;
  if (!prefix) return { kind: input.sessionHasRequests ? "compacted" : "root" };

  if (input.atLeaf && input.inputMatch) {
    return { kind: "retry", request: input.inputMatch.id, depth: prefix.depth };
  }
  if (input.outputMatch) {
    // Continuing from an output that another request already continued is a rollback/edit.
    return {
      kind: input.forked ? "branch" : "continue",
      request: input.outputMatch,
      depth: prefix.depth,
    };
  }
  if (!input.atLeaf && input.inputMatch) {
    return {
      kind: input.inputMatch.hasOutput ? "rewrite" : input.forked ? "branch" : "continue",
      request: input.inputMatch.id,
      depth: prefix.depth,
    };
  }
  return { kind: "branch", request: input.previous, depth: prefix.depth };
}

/** Differences from the previous request in the session; `undefined` when nothing changed. */
export function classifyChanges(
  previous:
    | {
        id: string;
        model: string;
        system: string | null;
        toolset: string | null;
        params: string | null;
      }
    | undefined,
  current: { model: string; system: string | null; toolset: string | null; params: string | null },
): TelemetryChanges | undefined {
  if (!previous) return undefined;
  const changes: Omit<TelemetryChanges, "previous"> = {};
  for (const field of ["system", "toolset", "params"] as const) {
    if (previous[field] !== current[field]) {
      changes[field] = {
        ...(previous[field] ? { from: previous[field] } : {}),
        ...(current[field] ? { to: current[field] } : {}),
      };
    }
  }
  if (previous.model !== current.model) {
    changes.model = { from: previous.model, to: current.model };
  }
  return Object.keys(changes).length > 0 ? { previous: previous.id, ...changes } : undefined;
}
