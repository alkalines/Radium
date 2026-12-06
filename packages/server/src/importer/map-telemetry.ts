import type { StoredTelemetryAttempt, TelemetryChanges } from "contracts/telemetry/telemetry";

import { toBuffer } from "platform/db/bytes";
import {
  creationDate,
  msDate,
  optBool,
  optBytes,
  optNumber,
  optObject,
  optString,
  reqBool,
  reqNumber,
  reqString,
  reqStringArray,
  rowWhere,
  tableRows,
} from "./convex-export";
import { workspaceTelemetrySecretNamespace } from "platform/secrets/namespaces";
import { storageBytesVerified } from "./map-chats";
import { addIssue, carryRowCustody, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * Gateway telemetry: blobs, toolset membership, the conversation node tree, sessions, requests
 * and export destinations. Sealed envelopes copy byte-for-byte, including the ones Convex kept in
 * file storage above its inline limit (read back from `_storage` into the `bytea` column).
 * Fingerprint-only blobs stay fingerprint-only. Legacy trace-era blobs (kind `legacy`) and the
 * request `legacy` pointers are not carried (their rows were already migrated into requests);
 * references to them read as absent, counted in the report.
 */

const BLOB_KINDS = ["message", "system", "tool", "toolset", "params", "headers"] as const;
const REQUEST_SOURCES = ["chatroom", "gateway"] as const;
const REQUEST_STATUSES = ["ok", "error", "aborted"] as const;
const LINEAGE_KINDS = ["root", "continue", "retry", "rewrite", "branch", "compacted"] as const;
const DESTINATION_KINDS = ["otlp", "webhook"] as const;

export function mapTelemetryBlobs(ctx: ImportContext): Set<string> {
  const imported = new Set<string>();
  const seenHashes = new Set<string>();
  for (const row of tableRows(ctx.data, "telemetry_blobs")) {
    const where = rowWhere("telemetry_blobs", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      carryRowCustody(
        ctx,
        where,
        "telemetry_blobs",
        row._id,
        { workspaceId, chatId: null, userId: null },
        row,
      );
      const kind = reqString(row, where, "kind");
      if (kind === "legacy") {
        noteRepair(ctx, "legacy telemetry blobs skipped");
        return;
      }
      if (!(BLOB_KINDS as readonly string[]).includes(kind)) {
        addIssue(ctx, where, `unknown telemetry blob kind ${kind}`);
        return;
      }
      const hash = reqString(row, where, "hash");
      const hashKey = `${workspaceId}\0${hash}`;
      if (seenHashes.has(hashKey)) {
        addIssue(ctx, where, "duplicate telemetry blob hash in workspace");
        return;
      }
      seenHashes.add(hashKey);

      let sealedEpoch: number | null = null;
      let sealedRequestId: string | null = null;
      let sealedCapsule: Buffer | null = null;
      let sealedEnvelope: Buffer | null = null;
      const sealed = optObject(row, where, "sealed");
      const storageId = optString(row, where, "storage");
      if (sealed) {
        const envelope = optBytes(sealed, where, "envelope");
        if (envelope !== undefined && storageId !== undefined) {
          addIssue(ctx, where, "sealed blob has both an inline envelope and a storage file");
          return;
        }
        let envelopeBytes = envelope;
        if (envelopeBytes === undefined && storageId !== undefined) {
          envelopeBytes = storageBytesVerified(ctx, where, storageId);
          if (envelopeBytes === undefined) return;
        }
        if (envelopeBytes === undefined) {
          noteRepair(ctx, "sealed telemetry blobs without envelopes imported as fingerprints");
        } else {
          sealedEpoch = reqNumber(sealed, where, "epoch");
          sealedRequestId = reqString(sealed, where, "requestId");
          const capsule = sealed.capsule;
          if (!(capsule instanceof Uint8Array)) {
            addIssue(ctx, where, "sealed.capsule must be bytes");
            return;
          }
          sealedCapsule = toBuffer(capsule);
          sealedEnvelope = toBuffer(envelopeBytes);
        }
      } else if (row.content !== undefined || storageId !== undefined) {
        // Plaintext content columns are never carried; the fingerprint (hash/size) still joins
        // the conversation tree exactly as a content-off capture would.
        noteRepair(ctx, "plaintext telemetry contents dropped (fingerprint only)");
      }

      imported.add(row._id);
      ctx.plan.telemetryBlobs.push({
        id: row._id,
        workspaceId,
        hash,
        kind: kind as (typeof BLOB_KINDS)[number],
        size: reqNumber(row, where, "size"),
        sealedEpoch,
        sealedRequestId,
        sealedCapsule,
        sealedEnvelope,
        createdAt: creationDate(row),
      });
    });
  }
  return imported;
}

export function mapTelemetryNodes(ctx: ImportContext, blobIds: Set<string>): Set<string> {
  const blobWorkspace = new Map(ctx.plan.telemetryBlobs.map((blob) => [blob.id, blob.workspaceId]));
  const exportDepths = new Map<string, number>();
  for (const row of tableRows(ctx.data, "telemetry_nodes")) {
    if (typeof row.depth === "number") exportDepths.set(row._id, row.depth);
  }

  type Candidate = {
    id: string;
    workspaceId: string;
    hash: string;
    parentId: string | null;
    blobId: string;
    depth: number;
    origin: "input" | "output";
    where: string;
  };
  const candidates: Candidate[] = [];
  const seenHashes = new Set<string>();
  for (const row of tableRows(ctx.data, "telemetry_nodes")) {
    const where = rowWhere("telemetry_nodes", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      carryRowCustody(
        ctx,
        where,
        "telemetry_nodes",
        row._id,
        { workspaceId, chatId: null, userId: null },
        row,
      );
      const blobId = reqString(row, where, "blob");
      if (!blobIds.has(blobId)) {
        noteRepair(ctx, "telemetry nodes skipped (legacy or missing blob)");
        return;
      }
      if (blobWorkspace.get(blobId) !== workspaceId) {
        addIssue(ctx, where, "node blob belongs to another workspace");
        return;
      }
      const origin = reqString(row, where, "origin");
      if (origin !== "input" && origin !== "output") {
        addIssue(ctx, where, `unknown node origin ${origin}`);
        return;
      }
      const hash = reqString(row, where, "hash");
      const hashKey = `${workspaceId}\0${hash}`;
      if (seenHashes.has(hashKey)) {
        addIssue(ctx, where, "duplicate telemetry node hash in workspace");
        return;
      }
      seenHashes.add(hashKey);
      candidates.push({
        id: row._id,
        workspaceId,
        hash,
        parentId: optString(row, where, "parent") ?? null,
        blobId,
        depth: reqNumber(row, where, "depth"),
        origin,
        where,
      });
    });
  }

  // Parents first (depth order), so the self-foreign-key holds at insert time.
  candidates.sort((a, b) => a.depth - b.depth);
  const imported = new Set<string>();
  for (const node of candidates) {
    if (node.parentId !== null) {
      if (!exportDepths.has(node.parentId)) {
        addIssue(ctx, node.where, `parent node ${node.parentId} is not in the export`);
        continue;
      }
      if (!imported.has(node.parentId)) {
        // The parent exists in the export but was skipped above (legacy subtree): skip quietly.
        noteRepair(ctx, "telemetry nodes skipped (legacy subtree)");
        continue;
      }
      const parentDepth = exportDepths.get(node.parentId);
      if (parentDepth === undefined || node.depth !== parentDepth + 1) {
        addIssue(ctx, node.where, "node depth does not follow its parent");
        continue;
      }
    }
    imported.add(node.id);
    ctx.plan.telemetryNodes.push({
      id: node.id,
      workspaceId: node.workspaceId,
      hash: node.hash,
      parentId: node.parentId,
      blobId: node.blobId,
      depth: node.depth,
      origin: node.origin,
    });
  }

  const toolsetWorkspace = new Map<string, string>();
  for (const blob of ctx.plan.telemetryBlobs) {
    if (blob.kind === "toolset") toolsetWorkspace.set(blob.id, blob.workspaceId);
  }
  const positions = new Set<string>();
  for (const row of tableRows(ctx.data, "telemetry_toolset_tools")) {
    const where = rowWhere("telemetry_toolset_tools", row);
    mapRow(ctx, where, () => {
      const toolset = reqString(row, where, "toolset");
      const tool = reqString(row, where, "tool");
      if (!toolsetWorkspace.has(toolset) || !blobIds.has(tool)) {
        noteRepair(ctx, "toolset memberships dropped (legacy or missing blob)");
        return;
      }
      const workspaceId = reqString(row, where, "workspace");
      if (
        workspaceId !== toolsetWorkspace.get(toolset) ||
        blobWorkspace.get(tool) !== workspaceId
      ) {
        addIssue(ctx, where, "toolset membership crosses workspaces");
        return;
      }
      const position = reqNumber(row, where, "position");
      const key = `${toolset}\0${position}`;
      if (positions.has(key)) {
        addIssue(ctx, where, "duplicate toolset position");
        return;
      }
      positions.add(key);
      ctx.plan.telemetryToolsetTools.push({ toolsetId: toolset, position, toolId: tool });
    });
  }

  return imported;
}

export function mapTelemetrySessions(ctx: ImportContext): Set<string> {
  const imported = new Set<string>();
  const seenKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "telemetry_sessions")) {
    const where = rowWhere("telemetry_sessions", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      carryRowCustody(
        ctx,
        where,
        "telemetry_sessions",
        row._id,
        { workspaceId, chatId: optString(row, where, "chatId") ?? null, userId: null },
        row,
      );
      const key = reqString(row, where, "key");
      const keyKey = `${workspaceId}\0${key}`;
      if (seenKeys.has(keyKey)) {
        addIssue(ctx, where, "duplicate telemetry session key in workspace");
        return;
      }
      seenKeys.add(keyKey);
      let chatId: string | null = null;
      const chatRaw = optString(row, where, "chatId");
      if (chatRaw !== undefined) {
        const meta = ctx.chatMeta.get(chatRaw);
        if (meta !== undefined && meta.workspaceId === workspaceId) {
          chatId = chatRaw;
        } else {
          noteRepair(ctx, "telemetry session chats nulled (missing or foreign)");
        }
      }
      imported.add(row._id);
      ctx.plan.telemetrySessions.push({
        id: row._id,
        workspaceId,
        key,
        parentKey: optString(row, where, "parentKey") ?? null,
        chatId,
        startedAt: msDate(reqNumber(row, where, "startedAt")),
      });
    });
  }
  return imported;
}

type SealedErrorFields = {
  epoch: number | null;
  capsule: Buffer | null;
  envelope: Buffer | null;
};

/** Reads the sealed error triple; a plaintext `error` without one is dropped and counted. */
function mapSealedError(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
): SealedErrorFields | undefined {
  const sealed = optObject(row, where, "sealedError");
  if (!sealed) {
    if (row.error !== undefined) {
      noteRepair(ctx, "telemetry request errors dropped (plaintext, unsealed)");
    }
    return { epoch: null, capsule: null, envelope: null };
  }
  const capsule = sealed.capsule;
  const envelope = sealed.envelope;
  if (!(capsule instanceof Uint8Array) || !(envelope instanceof Uint8Array)) {
    addIssue(ctx, where, "sealedError capsule/envelope must be bytes");
    return undefined;
  }
  return {
    epoch: reqNumber(sealed, where, "epoch"),
    capsule: toBuffer(capsule),
    envelope: toBuffer(envelope),
  };
}

type LineageFields = {
  kind: (typeof LINEAGE_KINDS)[number];
  requestId: string | null;
  depth: number | null;
};

/** Reads the lineage object into its columns; `undefined` (with a refusal) when malformed. */
function mapLineage(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
  exportRequestIds: ReadonlySet<string>,
): LineageFields | undefined {
  const lineage = optObject(row, where, "lineage");
  if (!lineage) {
    addIssue(ctx, where, "telemetry request has no lineage");
    return undefined;
  }
  const kind = lineage.kind;
  if (typeof kind !== "string" || !(LINEAGE_KINDS as readonly string[]).includes(kind)) {
    addIssue(ctx, where, `unknown lineage kind ${String(kind)}`);
    return undefined;
  }
  let requestId: string | null = null;
  if (typeof lineage.request === "string") {
    if (exportRequestIds.has(lineage.request)) {
      requestId = lineage.request;
    } else {
      noteRepair(ctx, "telemetry lineage pointers nulled (request missing)");
    }
  }
  let depth: number | null = null;
  if (lineage.depth !== undefined) {
    if (typeof lineage.depth !== "number" || !Number.isInteger(lineage.depth)) {
      addIssue(ctx, where, "lineage depth must be an integer");
      return undefined;
    }
    depth = lineage.depth;
  }
  return { kind: kind as (typeof LINEAGE_KINDS)[number], requestId, depth };
}

type RequestAttribution = {
  chatId: string | null;
  apiKeyId: string | null;
  userId: string | null;
  sessionId: string | null;
  credentialId: string | null;
};

/** Resolves a request's chat/API key/user/session/credential attribution, repairs counted. */
function requestAttribution(
  ctx: ImportContext,
  where: string,
  workspaceId: string,
  sessionIds: ReadonlySet<string>,
  row: Record<string, unknown>,
): RequestAttribution {
  let chatId: string | null = null;
  const chatRaw = optString(row, where, "chatId");
  if (chatRaw !== undefined) {
    const meta = ctx.chatMeta.get(chatRaw);
    if (meta !== undefined && meta.workspaceId === workspaceId) {
      chatId = chatRaw;
    } else {
      noteRepair(ctx, "telemetry request chats nulled (missing or foreign)");
    }
  }

  let apiKeyId: string | null = null;
  const apiKeyRaw = optString(row, where, "apiKey");
  if (apiKeyRaw !== undefined) {
    if (ctx.importedApiKeyIds.has(apiKeyRaw)) {
      apiKeyId = apiKeyRaw;
    } else {
      noteRepair(ctx, "telemetry request API keys nulled (dropped Worker key or missing)");
    }
  }

  const userRaw = optString(row, where, "userId");
  const userId = userRaw !== undefined && ctx.userIds.has(userRaw) ? userRaw : null;

  let sessionId: string | null = null;
  const sessionRaw = optString(row, where, "session");
  if (sessionRaw !== undefined) {
    if (sessionIds.has(sessionRaw)) {
      sessionId = sessionRaw;
    } else {
      noteRepair(ctx, "telemetry request sessions nulled (missing)");
    }
  }

  let credentialId: string | null = null;
  const credentialRaw = optString(row, where, "credential");
  if (credentialRaw !== undefined && ctx.credentialIds.has(credentialRaw)) {
    credentialId = credentialRaw;
  }

  return { chatId, apiKeyId, userId, sessionId, credentialId };
}

function numOrNull(record: Record<string, unknown>, field: string): number | null {
  const value = record[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function mapTelemetryRequests(
  ctx: ImportContext,
  blobIds: Set<string>,
  nodeIds: Set<string>,
  sessionIds: Set<string>,
): void {
  const exportRequestIds = new Set(tableRows(ctx.data, "telemetry_requests").map((row) => row._id));
  const blobRef = (value: string | undefined): string | null => {
    if (value === undefined) return null;
    if (!blobIds.has(value)) {
      noteRepair(ctx, "telemetry request blob references nulled (legacy or missing)");
      return null;
    }
    return value;
  };
  const nodeRef = (value: string | undefined): string | null => {
    if (value === undefined) return null;
    if (!nodeIds.has(value)) {
      noteRepair(ctx, "telemetry request node references nulled (legacy or missing)");
      return null;
    }
    return value;
  };

  const seen = new Set<string>();
  for (const row of tableRows(ctx.data, "telemetry_requests")) {
    const where = rowWhere("telemetry_requests", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      carryRowCustody(
        ctx,
        where,
        "telemetry_requests",
        row._id,
        {
          workspaceId,
          chatId: optString(row, where, "chatId") ?? null,
          userId: optString(row, where, "userId") ?? null,
        },
        row,
      );
      const requestId = reqString(row, where, "requestId");
      const seenKey = `${workspaceId}\0${requestId}`;
      if (seen.has(seenKey)) {
        addIssue(ctx, where, "duplicate telemetry request id in workspace");
        return;
      }
      seen.add(seenKey);
      const source = reqString(row, where, "source");
      if (!(REQUEST_SOURCES as readonly string[]).includes(source)) {
        addIssue(ctx, where, `unknown telemetry source ${source}`);
        return;
      }
      const status = reqString(row, where, "status");
      if (!(REQUEST_STATUSES as readonly string[]).includes(status)) {
        addIssue(ctx, where, `unknown telemetry status ${status}`);
        return;
      }

      const { chatId, apiKeyId, userId, sessionId, credentialId } = requestAttribution(
        ctx,
        where,
        workspaceId,
        sessionIds,
        row,
      );
      if (source === "chatroom" && chatId === null) {
        addIssue(ctx, where, "chatroom telemetry request has no chat");
        return;
      }

      const usage = optObject(row, where, "usage") ?? {};
      const sealedError = mapSealedError(ctx, where, row);
      if (!sealedError) return;
      if (row.legacy !== undefined) {
        noteRepair(ctx, "migrated legacy trace requests imported without legacy payloads");
      }
      const lineage = mapLineage(ctx, where, row, exportRequestIds);
      if (!lineage) return;

      const attemptsRaw = row.attempts;
      if (!Array.isArray(attemptsRaw)) {
        addIssue(ctx, where, "attempts must be an array");
        return;
      }
      // Upstream error text never crosses into the new schema (attempts store error kinds only).
      const attempts = attemptsRaw.map((attempt) => {
        if (typeof attempt !== "object" || attempt === null || Array.isArray(attempt)) {
          return attempt;
        }
        const { message: _dropped, ...rest } = attempt as Record<string, unknown>;
        return rest;
      }) as StoredTelemetryAttempt[];

      ctx.plan.telemetryRequests.push({
        id: row._id,
        workspaceId,
        requestId,
        source: source as (typeof REQUEST_SOURCES)[number],
        apiKeyId,
        userId,
        chatId,
        sessionId,
        model: reqString(row, where, "model"),
        provider: optString(row, where, "provider") ?? null,
        credentialId,
        stream: reqBool(row, where, "stream"),
        status: status as (typeof REQUEST_STATUSES)[number],
        canceled: optBool(row, where, "canceled", false),
        startedAt: msDate(reqNumber(row, where, "startedAt")),
        endedAt: msDate(reqNumber(row, where, "endedAt")),
        durationMs: reqNumber(row, where, "durationMs"),
        ttftMs: numOrNull(row, "ttftMs"),
        generationMs: numOrNull(row, "generationMs"),
        finishReason: optString(row, where, "finishReason") ?? null,
        inputTokens: numOrNull(usage, "inputTokens"),
        outputTokens: numOrNull(usage, "outputTokens"),
        totalTokens: numOrNull(usage, "totalTokens"),
        reasoningTokens: numOrNull(usage, "reasoningTokens"),
        cacheReadTokens: numOrNull(usage, "cacheReadTokens"),
        cacheWriteTokens: numOrNull(usage, "cacheWriteTokens"),
        cacheWrite1hTokens: numOrNull(usage, "cacheWrite1hTokens"),
        requestedServiceTier: optString(row, where, "requestedServiceTier") ?? null,
        servedServiceTier: optString(row, where, "servedServiceTier") ?? null,
        estimatedCost: numOrNull(row, "estimatedCost"),
        reportedCost: numOrNull(row, "reportedCost"),
        upstreamInferenceCost: numOrNull(row, "upstreamInferenceCost"),
        providerGenerationId: optString(row, where, "providerGenerationId") ?? null,
        sealedErrorEpoch: sealedError.epoch,
        sealedErrorCapsule: sealedError.capsule,
        sealedErrorEnvelope: sealedError.envelope,
        attempts,
        inputNodeId: nodeRef(optString(row, where, "input")),
        outputNodeId: nodeRef(optString(row, where, "output")),
        systemBlobId: blobRef(optString(row, where, "system")),
        toolsetBlobId: blobRef(optString(row, where, "toolset")),
        paramsBlobId: blobRef(optString(row, where, "params")),
        headersBlobId: blobRef(optString(row, where, "headers")),
        recordsInputs: reqBool(row, where, "recordsInputs"),
        recordsOutputs: reqBool(row, where, "recordsOutputs"),
        lineageKind: lineage.kind,
        lineageRequestId: lineage.requestId,
        lineageDepth: lineage.depth,
        changes: (optObject(row, where, "changes") ?? null) as TelemetryChanges | null,
      });
    });
  }
}

export function mapTelemetryDestinations(ctx: ImportContext): void {
  const secretKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "secretStore:secrets")) {
    if (typeof row.namespace === "string" && typeof row.name === "string") {
      secretKeys.add(`${row.namespace}\0${row.name}`);
    }
  }
  for (const row of tableRows(ctx.data, "telemetry_destinations")) {
    const where = rowWhere("telemetry_destinations", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const kind = reqString(row, where, "kind");
      if (!(DESTINATION_KINDS as readonly string[]).includes(kind)) {
        addIssue(ctx, where, `unknown destination kind ${kind}`);
        return;
      }
      const samplingRate = reqNumber(row, where, "samplingRate");
      if (samplingRate < 0 || samplingRate > 1) {
        addIssue(ctx, where, "samplingRate must be within 0..1");
        return;
      }
      const secretName = optString(row, where, "secretName");
      let hasHeaders = false;
      if (secretName !== undefined) {
        const namespace = workspaceTelemetrySecretNamespace(workspaceId, secretName);
        if (secretKeys.has(`${namespace}\0headers`)) {
          hasHeaders = true;
        } else {
          noteRepair(ctx, "destination header flags cleared (secret missing)");
        }
      }
      const lastDeliveryAt = optNumber(row, where, "lastDeliveryAt");
      ctx.plan.telemetryDestinations.push({
        id: row._id,
        workspaceId,
        kind: kind as (typeof DESTINATION_KINDS)[number],
        name: reqString(row, where, "name"),
        endpoint: reqString(row, where, "endpoint"),
        hasHeaders,
        enabled: reqBool(row, where, "enabled"),
        privacyMode: reqBool(row, where, "privacyMode"),
        samplingRate,
        includeApiKeys: reqStringArray(row, where, "includeApiKeys"),
        excludeApiKeys: reqStringArray(row, where, "excludeApiKeys"),
        lastDeliveryAt: lastDeliveryAt === undefined ? null : msDate(lastDeliveryAt),
        lastError: optString(row, where, "lastError") ?? null,
        createdAt: creationDate(row),
      });
    });
  }
}
