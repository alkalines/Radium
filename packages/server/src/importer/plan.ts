import type { account, session, user, verification } from "platform/db/schema/auth";
import type {
  e2eeChatKeys,
  e2eeChatKeyWraps,
  e2eeCapsules,
  chatMembers,
  chatMessages,
  chats,
} from "platform/db/schema/chats";
import type {
  e2eeIdentities,
  e2eeKeyBundles,
  e2eeTrustStores,
  e2eeWorkspaceEpochs,
  e2eeWorkspaceGrants,
  e2eeRosters,
  e2eeInvites,
  e2eePhrases,
  e2eeJoinRequests,
  e2eeLegacyCustody,
} from "platform/db/schema/e2ee";
import { utf8 } from "radium-crypto";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import type { chatFiles, files } from "platform/db/schema/files";
import type {
  apiKeys,
  authors,
  chatCompletions,
  credentialLimits,
  limitEvents,
  models,
  workspaceCredentials,
  workspaceProviders,
} from "gateway/db/schema/gateway";
import type { logEvents } from "platform/db/schema/logging";
import type { notifications, pushSubscriptions } from "observability/db/schema/notifications";
import type { userPreferences } from "platform/db/schema/preferences";
import type { projects } from "platform/db/schema/projects";
import type { secrets, secretEvents } from "platform/db/schema/secrets";
import type {
  telemetryBlobs,
  telemetryDestinations,
  telemetryNodes,
  telemetryRequests,
  telemetrySessions,
  telemetryToolsetTools,
} from "observability/db/schema/telemetry";
import type {
  chatMcpServers,
  mcpServers,
  workspaceDefaultMcpServers,
} from "platform/db/schema/tools";
import type { projectFolders, workers } from "platform/db/schema/workers";
import type {
  e2eeWorkerKeys,
  e2eeWorkerPairings,
  workerEnrollments,
} from "agent-runtime/db/schema/workers";
import type { acpUsage, acpModelPrices } from "agent-runtime/db/schema/usage";
import type { acpAgents } from "agent-runtime/db/schema/acp";
import type {
  workspaces,
  workspaceMembers,
  workspaceSettings,
} from "platform/db/schema/workspaces";

import { createHash } from "node:crypto";

import { decodeBase64, tableRows, type ConvexExportData, type ExportRow } from "./convex-export";

/**
 * The import plan: every row the importer will insert, already mapped and validated, plus the
 * blobs to write first. Mapping never touches the database, so a plan can be built (and refused)
 * before anything is written; `run.ts` executes it in one transaction.
 */

type Insert<T> = T extends { $inferInsert: infer I } ? I : never;

export type ImportPlan = {
  users: Insert<typeof user>[];
  sessions: Insert<typeof session>[];
  accounts: Insert<typeof account>[];
  verifications: Insert<typeof verification>[];
  authors: Insert<typeof authors>[];
  models: Insert<typeof models>[];
  workspaces: Insert<typeof workspaces>[];
  workspaceMembers: Insert<typeof workspaceMembers>[];
  workspaceSettings: Insert<typeof workspaceSettings>[];
  projects: Insert<typeof projects>[];
  projectFolders: Insert<typeof projectFolders>[];
  workers: Insert<typeof workers>[];
  workerEnrollments: Insert<typeof workerEnrollments>[];
  e2eeWorkerKeys: Insert<typeof e2eeWorkerKeys>[];
  e2eeWorkerPairings: Insert<typeof e2eeWorkerPairings>[];
  identities: Insert<typeof e2eeIdentities>[];
  keyBundles: Insert<typeof e2eeKeyBundles>[];
  trustStores: Insert<typeof e2eeTrustStores>[];
  workspaceEpochs: Insert<typeof e2eeWorkspaceEpochs>[];
  workspaceGrants: Insert<typeof e2eeWorkspaceGrants>[];
  rosters: Insert<typeof e2eeRosters>[];
  invites: Insert<typeof e2eeInvites>[];
  phrases: Insert<typeof e2eePhrases>[];
  joinRequests: Insert<typeof e2eeJoinRequests>[];
  workspaceProviders: Insert<typeof workspaceProviders>[];
  workspaceCredentials: Insert<typeof workspaceCredentials>[];
  credentialLimits: Insert<typeof credentialLimits>[];
  apiKeys: Insert<typeof apiKeys>[];
  chatCompletions: Insert<typeof chatCompletions>[];
  limitEvents: Insert<typeof limitEvents>[];
  mcpServers: Insert<typeof mcpServers>[];
  workspaceDefaultMcpServers: Insert<typeof workspaceDefaultMcpServers>[];
  chatMcpServers: Insert<typeof chatMcpServers>[];
  chats: Insert<typeof chats>[];
  chatMembers: Insert<typeof chatMembers>[];
  e2eeCapsules: Insert<typeof e2eeCapsules>[];
  chatMessages: Insert<typeof chatMessages>[];
  e2eeChatKeys: Insert<typeof e2eeChatKeys>[];
  e2eeChatKeyWraps: Insert<typeof e2eeChatKeyWraps>[];
  files: Insert<typeof files>[];
  chatFiles: Insert<typeof chatFiles>[];
  telemetryBlobs: Insert<typeof telemetryBlobs>[];
  telemetryToolsetTools: Insert<typeof telemetryToolsetTools>[];
  telemetryNodes: Insert<typeof telemetryNodes>[];
  telemetrySessions: Insert<typeof telemetrySessions>[];
  telemetryRequests: Insert<typeof telemetryRequests>[];
  telemetryDestinations: Insert<typeof telemetryDestinations>[];
  acpAgents: Insert<typeof acpAgents>[];
  acpModelPrices: Insert<typeof acpModelPrices>[];
  acpUsage: Insert<typeof acpUsage>[];
  notifications: Insert<typeof notifications>[];
  pushSubscriptions: Insert<typeof pushSubscriptions>[];
  userPreferences: Insert<typeof userPreferences>[];
  secrets: Insert<typeof secrets>[];
  secretEvents: Insert<typeof secretEvents>[];
  logEvents: Insert<typeof logEvents>[];
  /** Blob bytes to write under their file id before the transaction (chat attachments). */
  blobsToWrite: { id: string; bytes: Uint8Array }[];
  /** Carried custody boxes, ready to insert as sidecars verbatim. */
  legacyCustody: Insert<typeof e2eeLegacyCustody>[];
  /** Legacy plaintext payloads to custody-seal inside the import transaction. */
  custodyPayloads: CustodyPayload[];
};

/** One legacy plaintext payload: the JSON field subset sealed to custody at import. */
export type CustodyPayload = {
  id: string;
  workspaceId: string | null;
  chatId: string | null;
  userId: string | null;
  tableName: string;
  recordId: string;
  plaintext: Uint8Array;
};

export function emptyPlan(): ImportPlan {
  return {
    users: [],
    sessions: [],
    accounts: [],
    verifications: [],
    authors: [],
    models: [],
    workspaces: [],
    workspaceMembers: [],
    workspaceSettings: [],
    projects: [],
    projectFolders: [],
    workers: [],
    workerEnrollments: [],
    e2eeWorkerKeys: [],
    e2eeWorkerPairings: [],
    identities: [],
    keyBundles: [],
    trustStores: [],
    workspaceEpochs: [],
    workspaceGrants: [],
    rosters: [],
    invites: [],
    phrases: [],
    joinRequests: [],
    workspaceProviders: [],
    workspaceCredentials: [],
    credentialLimits: [],
    apiKeys: [],
    chatCompletions: [],
    limitEvents: [],
    mcpServers: [],
    workspaceDefaultMcpServers: [],
    chatMcpServers: [],
    chats: [],
    chatMembers: [],
    e2eeCapsules: [],
    chatMessages: [],
    e2eeChatKeys: [],
    e2eeChatKeyWraps: [],
    files: [],
    chatFiles: [],
    telemetryBlobs: [],
    telemetryToolsetTools: [],
    telemetryNodes: [],
    telemetrySessions: [],
    telemetryRequests: [],
    telemetryDestinations: [],
    acpAgents: [],
    acpModelPrices: [],
    acpUsage: [],
    notifications: [],
    pushSubscriptions: [],
    userPreferences: [],
    secrets: [],
    secretEvents: [],
    logEvents: [],
    blobsToWrite: [],
    legacyCustody: [],
    custodyPayloads: [],
  };
}

/** One refusal reason found while planning; the import writes nothing while any exist. */
export type ImportIssue = { where: string; message: string };

/** Shared mapping state: the export, the plan being built, and id lookups for edge checks. */
export type ImportContext = {
  data: ConvexExportData;
  plan: ImportPlan;
  issues: ImportIssue[];
  /** Counted non-fatal repairs and drops, keyed by a stable label for the report. */
  repairs: Map<string, number>;
  /** Whether a Secret Store KEK version is configured on the target. */
  keyAvailable: (version: number) => boolean;
  /** Import time (epoch ms); expiry decisions use it, never row-local clocks. */
  now: number;
  userIds: Set<string>;
  /** Workspace id → owner id, read leniently from the raw export for edge checks. */
  workspaceOwners: Map<string, string>;
  /** Project id → workspace id. */
  projectWorkspaces: Map<string, string>;
  /** Chat id → { workspace, creator } for attribution and workspace-match checks. */
  chatMeta: Map<string, { workspaceId: string; userId: string }>;
  /** MCP server id → workspace id. */
  mcpWorkspaces: Map<string, string>;
  credentialIds: Set<string>;
  modelIds: Set<string>;
  /** Ids of API keys the plan imports. */
  importedApiKeyIds: Set<string>;
  /** Workspace id → imported Worker ids in it (folder and key edge checks). */
  workerWorkspaces: Map<string, string>;
  /** `table\0record` keys already carrying a custody sidecar (duplicate guard). */
  custodyKeys: Set<string>;
  /** Balance id → owner user id, for attributing legacy billings (completions). */
  balanceOwners: Map<string, string>;
  /** Owner user id → their workspace, for the same attribution. */
  workspaceByOwner: Map<string, string>;
  /** Chats whose E2EE binding was synthesized at import (no key row can exist yet). */
  synthesizedKeyChats: Set<string>;
};

/** Records one fatal mapping problem; planning continues so the operator sees every blocker. */
export function addIssue(ctx: ImportContext, where: string, message: string): void {
  ctx.issues.push({ where, message });
}

type CustodyLinkage = {
  workspaceId: string | null;
  chatId: string | null;
  userId: string | null;
};

/** Registers a custody sidecar slot; `false` (with an issue) when the record already has one. */
function claimCustodySlot(
  ctx: ImportContext,
  where: string,
  tableName: string,
  recordId: string,
): boolean {
  const key = `${tableName}\0${recordId}`;
  if (ctx.custodyKeys.has(key)) {
    addIssue(ctx, where, `duplicate custody sidecar for ${tableName}:${recordId}`);
    return false;
  }
  ctx.custodyKeys.add(key);
  return true;
}

/**
 * Carries one Convex custody `legacyContent` box into a sidecar verbatim. Storage-backed
 * envelopes (empty inline box + `storageId`) are inlined from the export's stored files,
 * verified against their metadata like chat attachments.
 */
export function carryCustodyBox(
  ctx: ImportContext,
  where: string,
  linkage: CustodyLinkage & { tableName: string; recordId: string },
  boxRecord: Record<string, unknown>,
): void {
  const kind = boxRecord.kind;
  if (
    kind !== "custody" &&
    kind !== "chat" &&
    kind !== "identity" &&
    kind !== "workspace_member" &&
    kind !== "workspace_owner"
  ) {
    addIssue(ctx, where, `unknown legacyContent kind ${String(kind)}`);
    return;
  }
  const keyId = boxRecord.keyId;
  const epoch = boxRecord.epoch;
  if (typeof keyId !== "string" || typeof epoch !== "number" || !Number.isInteger(epoch)) {
    addIssue(ctx, where, "custody box has no keyId/epoch");
    return;
  }
  let box = boxRecord.box instanceof Uint8Array ? boxRecord.box : undefined;
  const storageId = boxRecord.storageId;
  if (typeof storageId === "string" && storageId !== "") {
    const bytes = ctx.data.storage.get(storageId);
    if (bytes === undefined) {
      addIssue(
        ctx,
        where,
        "stored file is missing from the export; re-export with --include-file-storage",
      );
      return;
    }
    const meta = ctx.data.storageMeta.get(storageId);
    if (meta?.size !== undefined && meta.size !== bytes.byteLength) {
      addIssue(ctx, where, "stored file size does not match the export metadata");
      return;
    }
    if (meta?.sha256 !== undefined) {
      const expected = Buffer.from(decodeBase64(meta.sha256)).toString("hex");
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (expected !== actual) {
        addIssue(ctx, where, "stored file checksum does not match the export metadata");
        return;
      }
    }
    box = bytes;
  }
  if (!box) {
    addIssue(ctx, where, "custody box has no bytes");
    return;
  }
  if (!claimCustodySlot(ctx, where, linkage.tableName, linkage.recordId)) return;
  ctx.plan.legacyCustody.push({
    id: newId(),
    workspaceId: linkage.workspaceId,
    chatId: linkage.chatId,
    userId: linkage.userId,
    tableName: linkage.tableName,
    recordId: linkage.recordId,
    kind,
    keyId,
    epoch,
    box: toBuffer(box),
  });
}

/** Carries a row's `legacyContent` custody box when present; a no-op otherwise. */
export function carryRowCustody(
  ctx: ImportContext,
  where: string,
  tableName: string,
  recordId: string,
  linkage: CustodyLinkage,
  row: Record<string, unknown>,
): void {
  if (row.legacyContent === undefined) return;
  const value = row.legacyContent;
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    value instanceof Uint8Array
  ) {
    addIssue(ctx, where, "legacyContent must be an object");
    return;
  }
  carryCustodyBox(
    ctx,
    where,
    { ...linkage, tableName, recordId },
    value as Record<string, unknown>,
  );
}

/**
 * Queues one legacy plaintext payload (the JSON field subset for the row) to be custody-sealed
 * inside the import transaction. Shapes mirror Convex's Phase 9 adapters.
 */
export function addCustodyPayload(
  ctx: ImportContext,
  where: string,
  linkage: CustodyLinkage & { tableName: string; recordId: string },
  value: Record<string, unknown>,
): void {
  if (!claimCustodySlot(ctx, where, linkage.tableName, linkage.recordId)) return;
  ctx.plan.custodyPayloads.push({
    id: newId(),
    workspaceId: linkage.workspaceId,
    chatId: linkage.chatId,
    userId: linkage.userId,
    tableName: linkage.tableName,
    recordId: linkage.recordId,
    plaintext: utf8(JSON.stringify(value)),
  });
}

/** Counts one non-fatal repair or drop for the report. */
export function noteRepair(ctx: ImportContext, label: string): void {
  ctx.repairs.set(label, (ctx.repairs.get(label) ?? 0) + 1);
}

/** Runs `map` for one row, turning a `RowIssue` into a collected refusal instead of aborting. */
export function mapRow(ctx: ImportContext, where: string, map: () => void): void {
  try {
    map();
  } catch (error) {
    if (error instanceof Error && error.name === "RowIssue") {
      ctx.issues.push({ where, message: error.message });
      return;
    }
    throw error;
  }
}

/**
 * Builds the context and its lenient id lookups. Lookup reads tolerate malformed rows (the strict
 * mappers issue proper refusals for them); the lookups only answer "does this id exist, and in
 * which workspace" for edge checks and repairs.
 */
export function createImportContext(
  data: ConvexExportData,
  keyAvailable: (version: number) => boolean,
  now: number,
): ImportContext {
  const userIds = new Set<string>();
  for (const row of tableRows(data, "betterAuth:user")) userIds.add(row._id);

  const workspaceOwners = new Map<string, string>();
  for (const row of tableRows(data, "workspaces")) {
    const owner = row.ownerId;
    if (typeof owner === "string") workspaceOwners.set(row._id, owner);
  }

  const lenientString = (row: ExportRow, field: string): string | undefined => {
    const value = row[field];
    return typeof value === "string" ? value : undefined;
  };

  const projectWorkspaces = new Map<string, string>();
  for (const row of tableRows(data, "projects")) {
    const workspace = lenientString(row, "workspace");
    if (workspace !== undefined) projectWorkspaces.set(row._id, workspace);
  }

  const chatMeta = new Map<string, { workspaceId: string; userId: string }>();
  for (const row of tableRows(data, "aisdk_chats")) {
    const workspace = lenientString(row, "workspace");
    const userId = lenientString(row, "userId");
    if (workspace !== undefined && userId !== undefined) {
      chatMeta.set(row._id, { workspaceId: workspace, userId });
    }
  }

  const mcpWorkspaces = new Map<string, string>();
  for (const row of tableRows(data, "mcp_servers")) {
    const workspace = lenientString(row, "workspace");
    if (workspace !== undefined) mcpWorkspaces.set(row._id, workspace);
  }

  const workspaceByOwner = new Map<string, string>();
  for (const [workspaceId, ownerId] of workspaceOwners) {
    if (!workspaceByOwner.has(ownerId)) workspaceByOwner.set(ownerId, workspaceId);
  }

  return {
    data,
    plan: emptyPlan(),
    issues: [],
    repairs: new Map(),
    keyAvailable,
    now,
    userIds,
    workspaceOwners,
    projectWorkspaces,
    chatMeta,
    mcpWorkspaces,
    credentialIds: new Set(tableRows(data, "workspace_credentials").map((row) => row._id)),
    modelIds: new Set(tableRows(data, "models").map((row) => row._id)),
    importedApiKeyIds: new Set(),
    workerWorkspaces: new Map(),
    custodyKeys: new Set(),
    balanceOwners: new Map(
      tableRows(data, "balances").flatMap((row) =>
        typeof row.userId === "string" ? [[row._id, row.userId] as const] : [],
      ),
    ),
    workspaceByOwner,
    synthesizedKeyChats: new Set(),
  };
}
