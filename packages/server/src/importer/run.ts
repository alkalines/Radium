import { count, eq, inArray } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import { account, session, user, verification } from "platform/db/schema/auth";
import {
  chats,
  chatMembers,
  chatMessages,
  e2eeCapsules,
  e2eeChatKeys,
  e2eeChatKeyWraps,
} from "platform/db/schema/chats";
import {
  e2eeIdentities,
  e2eeInvites,
  e2eeJoinRequests,
  e2eeKeyBundles,
  e2eeLegacyCustody,
  e2eePhrases,
  e2eeWorkspaceEpochs,
  e2eeWorkspaceGrants,
  e2eeRosters,
  e2eeTrustStores,
} from "platform/db/schema/e2ee";
import { loadOrCreateCustodyKey, sealCustodyBox } from "platform/e2ee/custody";
import { chatFiles, files } from "platform/db/schema/files";
import {
  apiKeys,
  authors,
  chatCompletions,
  credentialLimits,
  limitEvents,
  models,
  workspaceCredentials,
  workspaceProviders,
} from "gateway/db/schema/gateway";
import { logEvents } from "platform/db/schema/logging";
import { notifications, pushSubscriptions } from "observability/db/schema/notifications";
import { userPreferences } from "platform/db/schema/preferences";
import { projects } from "platform/db/schema/projects";
import { secrets, secretEvents } from "platform/db/schema/secrets";
import {
  telemetryBlobs,
  telemetryDestinations,
  telemetryNodes,
  telemetryRequests,
  telemetrySessions,
  telemetryToolsetTools,
} from "observability/db/schema/telemetry";
import { acpAgents } from "agent-runtime/db/schema/acp";
import {
  e2eeWorkerKeys,
  e2eeWorkerPairings,
  workerEnrollments,
} from "agent-runtime/db/schema/workers";
import { chatMcpServers, mcpServers, workspaceDefaultMcpServers } from "platform/db/schema/tools";
import { acpModelPrices, acpUsage } from "agent-runtime/db/schema/usage";
import { workspaceMembers, workspaceSettings, workspaces } from "platform/db/schema/workspaces";
import { projectFolders, workers } from "platform/db/schema/workers";
import type { Blobs } from "platform/ports/blobs";
import type { Database } from "platform/ports/types";
import type { SecretNamespace } from "platform/secrets/namespaces";
import type { SecretStore } from "platform/secrets/store";

import { parseConvexExport, type ConvexExportData } from "./convex-export";
import {
  mapAccounts,
  mapAuthorsAndModels,
  mapSessions,
  mapUsers,
  mapVerifications,
} from "./map-auth";
import { mapChats, mapFiles, mapMcpServers } from "./map-chats";
import { mapIdentities, mapWorkspaceKeys } from "./map-e2ee";
import {
  mapApiKeys,
  mapCompletions,
  mapCredentials,
  mapLimitEvents,
  mapProviders,
} from "./map-gateway";
import { mapAcpLeftovers, mapLogEvents, mapNotifications, mapSecrets } from "./map-misc";
import { mapPreferences, mapProjects, mapWorkspaceSettings, mapWorkspaces } from "./map-workspaces";
import { mapWorkerGateway, mapWorkers } from "./map-workers";
import {
  mapTelemetryBlobs,
  mapTelemetryDestinations,
  mapTelemetryNodes,
  mapTelemetryRequests,
  mapTelemetrySessions,
} from "./map-telemetry";
import { createImportContext, type ImportIssue, type ImportPlan } from "./plan";
import { checkPreconditions } from "./preconditions";
import { ExportZip } from "./zip";

/**
 * One-shot import of a `convex export` ZIP into the Postgres schema (T11): parse and map the
 * whole export first (refusing before anything is written when preconditions or row mapping
 * fail), write attachment blobs, then insert every row in one transaction in foreign-key order,
 * and finally verify the load (imported ids present, blobs readable, secrets decryptable).
 * The target is expected to be a fresh database: non-empty write tables refuse unless
 * `allowNonempty` is set, and primary-key collisions refuse always.
 */

export type PlannedImport = {
  plan: ImportPlan;
  issues: ImportIssue[];
  repairs: Map<string, number>;
  data: ConvexExportData;
};

/** Refusal to import: carries every issue found so the operator can fix the export or target. */
export class ImportRefusedError extends Error {
  constructor(readonly issues: ImportIssue[]) {
    super(
      `import refused with ${issues.length} issue(s):\n` +
        issues.map((issue) => `  - [${issue.where}] ${issue.message}`).join("\n"),
    );
    this.name = "ImportRefusedError";
  }
}

/**
 * Parses an export ZIP and builds the full import plan without touching the database. Throws
 * only on a malformed archive; semantic refusals come back as `issues`.
 */
export function planImport(
  source: Uint8Array,
  keyAvailable: (version: number) => boolean,
  now: number = Date.now(),
): PlannedImport {
  const data = parseConvexExport(new ExportZip(source));
  const ctx = createImportContext(data, keyAvailable, now);
  checkPreconditions(ctx);
  mapUsers(ctx);
  mapSessions(ctx);
  mapAccounts(ctx);
  mapVerifications(ctx);
  mapAuthorsAndModels(ctx);
  mapWorkspaces(ctx);
  mapWorkspaceSettings(ctx);
  mapWorkers(ctx);
  mapProjects(ctx);
  mapPreferences(ctx);
  mapIdentities(ctx);
  mapWorkspaceKeys(ctx);
  mapProviders(ctx);
  mapCredentials(ctx);
  mapApiKeys(ctx);
  mapWorkerGateway(ctx);
  mapMcpServers(ctx);
  mapChats(ctx);
  mapFiles(ctx);
  mapCompletions(ctx);
  mapLimitEvents(ctx);
  const blobIds = mapTelemetryBlobs(ctx);
  const nodeIds = mapTelemetryNodes(ctx, blobIds);
  const sessionIds = mapTelemetrySessions(ctx);
  mapTelemetryRequests(ctx, blobIds, nodeIds, sessionIds);
  mapTelemetryDestinations(ctx);
  mapNotifications(ctx);
  mapAcpLeftovers(ctx);
  mapSecrets(ctx);
  mapLogEvents(ctx);
  return { plan: ctx.plan, issues: ctx.issues, repairs: ctx.repairs, data };
}

export type ImportReport = {
  /** Per export table: rows in the ZIP and rows imported from it. */
  tables: Record<string, { exported: number; imported: number }>;
  /** Tables present in the ZIP that the new schema does not carry, with row counts. */
  skipped: Record<string, number>;
  /** Tables the importer does not know (future or component tables), with row counts. */
  unknown: Record<string, number>;
  /** Counted repairs and drops, keyed by label. */
  repairs: Record<string, number>;
  blobsWritten: number;
  storageFilesExported: number;
  storageFilesReferenced: number;
};

/** Export tables that the new schema does not carry, by design (docs/tasks/14 data rules). */
const SKIPPED_TABLES = new Set([
  "balances",
  "keys",
  "ai_apps",
  "providers",
  "chatroom_settings",
  "subscription_state",
  "routing_cooldowns",
  "routing_sessions",
  "routing_cursors",
  "codemode_interactions",
  "telemetry_traces",
  "telemetry_spans",
  "telemetry_payloads",
  "telemetry_gc",
  "storage_sweeps",
  "chat_frames",
  "chat_viewers",
  "acp_streams",
  "acp_sessions",
  "acp_commands",
  "acp_interactions",
  "acp_agent_sessions",
  "acp_deferred_cleanups",
  "worker_agents",
  "worker_tasks",
  "worker_chat_calls",
  "worker_enrollments",
  "worker_gateway",
  "worker_presence",
  "worker_auth_challenges",
  "e2ee_device_recovery",
  "e2ee_migration_state",
  "e2ee_migration_jobs",
  "e2ee_legacy_storage",
  "e2ee_telemetry_proofs",
  "e2ee_telemetry_revisions",
  "betterAuth:jwks",
  "betterAuth:rateLimit",
  "migrations:migrations",
]);

export function buildReport(planned: PlannedImport): ImportReport {
  const { plan, data, repairs } = planned;
  const importedByTable: Record<string, number> = {
    "betterAuth:user": plan.users.length,
    "betterAuth:session": plan.sessions.length,
    "betterAuth:account": plan.accounts.length,
    "betterAuth:verification": plan.verifications.length,
    authors: plan.authors.length,
    models: plan.models.length,
    workspaces: plan.workspaces.length,
    workspace_members: plan.workspaceMembers.length,
    workspace_settings: plan.workspaceSettings.length,
    projects: plan.projects.length,
    user_preferences: plan.userPreferences.length,
    e2ee_identities: plan.identities.length,
    e2ee_key_bundles: plan.keyBundles.length,
    e2ee_trust_stores: plan.trustStores.length,
    e2ee_workspace_epochs: plan.workspaceEpochs.length,
    e2ee_workspace_grants: plan.workspaceGrants.length,
    e2ee_rosters: plan.rosters.length,
    e2ee_invites: plan.invites.length,
    e2ee_phrases: plan.phrases.length,
    e2ee_join_requests: plan.joinRequests.length,
    workspace_configurations: plan.workspaceProviders.length,
    workspace_credentials: plan.workspaceCredentials.length,
    credential_limits: plan.credentialLimits.length,
    api_keys: plan.apiKeys.length,
    chat_completions: plan.chatCompletions.length,
    limit_events: plan.limitEvents.length,
    mcp_servers: plan.mcpServers.length,
    aisdk_chats: plan.chats.length,
    chat_members: plan.chatMembers.length,
    e2ee_capsules: plan.e2eeCapsules.length,
    chat_messages: plan.chatMessages.length,
    e2ee_chat_keys: plan.e2eeChatKeys.length,
    e2ee_chat_key_wraps: plan.e2eeChatKeyWraps.length,
    chat_files: plan.files.length,
    telemetry_blobs: plan.telemetryBlobs.length,
    telemetry_toolset_tools: plan.telemetryToolsetTools.length,
    telemetry_nodes: plan.telemetryNodes.length,
    telemetry_sessions: plan.telemetrySessions.length,
    telemetry_requests: plan.telemetryRequests.length,
    telemetry_destinations: plan.telemetryDestinations.length,
    notifications: plan.notifications.length,
    push_subscriptions: plan.pushSubscriptions.length,
    acp_agents: plan.acpAgents.length,
    acp_model_prices: plan.acpModelPrices.length,
    acp_usage: plan.acpUsage.length,
    "secretStore:secrets": plan.secrets.length,
    "secretStore:secretEvents": plan.secretEvents.length,
    "logging:events": plan.logEvents.length,
    "workerIdentity:workers": plan.workers.length,
    "workerIdentity:keys": plan.workers.length,
    "workerIdentity:enrollments": plan.workerEnrollments.length,
    e2ee_worker_keys: plan.e2eeWorkerKeys.length,
    e2ee_worker_pairings: plan.e2eeWorkerPairings.length,
    e2ee_legacy_custody: plan.legacyCustody.length + plan.custodyPayloads.length,
  };

  const tables: ImportReport["tables"] = {};
  const skipped: Record<string, number> = {};
  const unknown: Record<string, number> = {};
  for (const [name, rows] of data.tables) {
    if (name in importedByTable) {
      tables[name] = { exported: rows.length, imported: importedByTable[name]! };
    } else if (
      SKIPPED_TABLES.has(name) ||
      name.startsWith("rateLimiter:") ||
      name.startsWith("workerIdentity:")
    ) {
      skipped[name] = rows.length;
    } else {
      unknown[name] = rows.length;
    }
  }

  return {
    tables,
    skipped,
    unknown,
    repairs: Object.fromEntries([...repairs.entries()].sort(([a], [b]) => a.localeCompare(b))),
    blobsWritten: plan.blobsToWrite.length,
    storageFilesExported: data.storage.size,
    storageFilesReferenced: plan.blobsToWrite.length,
  };
}

const INSERT_CHUNK = 500;

async function insertMany<T>(
  rows: readonly T[],
  insert: (chunk: T[]) => Promise<unknown>,
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += INSERT_CHUNK) {
    await insert(rows.slice(offset, offset + INSERT_CHUNK) as T[]);
  }
}

async function existingIds(
  db: Database,
  table: PgTable,
  column: PgColumn,
  ids: string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += INSERT_CHUNK) {
    const chunk = ids.slice(offset, offset + INSERT_CHUNK);
    if (chunk.length === 0) continue;
    const rows = await db.select({ id: column }).from(table).where(inArray(column, chunk));
    for (const row of rows) {
      const id: unknown = row.id;
      if (typeof id === "string") found.add(id);
    }
  }
  return found;
}

type WriteTable = { label: string; table: PgTable; column?: PgColumn; ids: string[] };

/** Id-bearing tables for emptiness and collision checks, with the plan's ids per table. */
function writeTables(plan: ImportPlan): WriteTable[] {
  const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);
  return [
    { label: "user", table: user, column: user.id, ids: ids(plan.users) },
    { label: "session", table: session, column: session.id, ids: ids(plan.sessions) },
    { label: "account", table: account, column: account.id, ids: ids(plan.accounts) },
    {
      label: "verification",
      table: verification,
      column: verification.id,
      ids: ids(plan.verifications),
    },
    { label: "authors", table: authors, column: authors.id, ids: ids(plan.authors) },
    { label: "models", table: models, column: models.id, ids: ids(plan.models) },
    { label: "workspaces", table: workspaces, column: workspaces.id, ids: ids(plan.workspaces) },
    {
      label: "workspace_members",
      table: workspaceMembers,
      column: workspaceMembers.id,
      ids: ids(plan.workspaceMembers),
    },
    { label: "projects", table: projects, column: projects.id, ids: ids(plan.projects) },
    {
      label: "e2ee_identities",
      table: e2eeIdentities,
      column: e2eeIdentities.id,
      ids: ids(plan.identities),
    },
    {
      label: "e2ee_key_bundles",
      table: e2eeKeyBundles,
      column: e2eeKeyBundles.id,
      ids: ids(plan.keyBundles),
    },
    {
      label: "e2ee_workspace_epochs",
      table: e2eeWorkspaceEpochs,
      column: e2eeWorkspaceEpochs.id,
      ids: ids(plan.workspaceEpochs),
    },
    {
      label: "e2ee_workspace_grants",
      table: e2eeWorkspaceGrants,
      column: e2eeWorkspaceGrants.id,
      ids: ids(plan.workspaceGrants),
    },
    { label: "e2ee_rosters", table: e2eeRosters, column: e2eeRosters.id, ids: ids(plan.rosters) },
    { label: "e2ee_invites", table: e2eeInvites, column: e2eeInvites.id, ids: ids(plan.invites) },
    { label: "e2ee_phrases", table: e2eePhrases, column: e2eePhrases.id, ids: ids(plan.phrases) },
    {
      label: "e2ee_join_requests",
      table: e2eeJoinRequests,
      column: e2eeJoinRequests.id,
      ids: ids(plan.joinRequests),
    },
    {
      label: "workspace_providers",
      table: workspaceProviders,
      column: workspaceProviders.id,
      ids: ids(plan.workspaceProviders),
    },
    {
      label: "workspace_credentials",
      table: workspaceCredentials,
      column: workspaceCredentials.id,
      ids: ids(plan.workspaceCredentials),
    },
    { label: "api_keys", table: apiKeys, column: apiKeys.id, ids: ids(plan.apiKeys) },
    {
      label: "chat_completions",
      table: chatCompletions,
      column: chatCompletions.id,
      ids: ids(plan.chatCompletions),
    },
    {
      label: "limit_events",
      table: limitEvents,
      column: limitEvents.id,
      ids: ids(plan.limitEvents),
    },
    { label: "mcp_servers", table: mcpServers, column: mcpServers.id, ids: ids(plan.mcpServers) },
    { label: "chats", table: chats, column: chats.id, ids: ids(plan.chats) },
    {
      label: "e2ee_capsules",
      table: e2eeCapsules,
      column: e2eeCapsules.id,
      ids: ids(plan.e2eeCapsules),
    },
    {
      label: "chat_messages",
      table: chatMessages,
      column: chatMessages.id,
      ids: ids(plan.chatMessages),
    },
    {
      label: "e2ee_chat_keys",
      table: e2eeChatKeys,
      column: e2eeChatKeys.id,
      ids: ids(plan.e2eeChatKeys),
    },
    {
      label: "e2ee_chat_key_wraps",
      table: e2eeChatKeyWraps,
      column: e2eeChatKeyWraps.id,
      ids: ids(plan.e2eeChatKeyWraps),
    },
    { label: "files", table: files, column: files.id, ids: ids(plan.files) },
    {
      label: "telemetry_blobs",
      table: telemetryBlobs,
      column: telemetryBlobs.id,
      ids: ids(plan.telemetryBlobs),
    },
    {
      label: "telemetry_nodes",
      table: telemetryNodes,
      column: telemetryNodes.id,
      ids: ids(plan.telemetryNodes),
    },
    {
      label: "telemetry_sessions",
      table: telemetrySessions,
      column: telemetrySessions.id,
      ids: ids(plan.telemetrySessions),
    },
    {
      label: "telemetry_requests",
      table: telemetryRequests,
      column: telemetryRequests.id,
      ids: ids(plan.telemetryRequests),
    },
    {
      label: "telemetry_destinations",
      table: telemetryDestinations,
      column: telemetryDestinations.id,
      ids: ids(plan.telemetryDestinations),
    },
    { label: "acp_agents", table: acpAgents, column: acpAgents.id, ids: ids(plan.acpAgents) },
    {
      label: "acp_model_prices",
      table: acpModelPrices,
      column: acpModelPrices.id,
      ids: ids(plan.acpModelPrices),
    },
    { label: "acp_usage", table: acpUsage, column: acpUsage.id, ids: ids(plan.acpUsage) },
    {
      label: "notifications",
      table: notifications,
      column: notifications.id,
      ids: ids(plan.notifications),
    },
    {
      label: "push_subscriptions",
      table: pushSubscriptions,
      column: pushSubscriptions.id,
      ids: ids(plan.pushSubscriptions),
    },
    { label: "secrets", table: secrets, column: secrets.id, ids: ids(plan.secrets) },
    {
      label: "secret_events",
      table: secretEvents,
      column: secretEvents.id,
      ids: ids(plan.secretEvents),
    },
    { label: "log_events", table: logEvents, column: logEvents.id, ids: ids(plan.logEvents) },
    { label: "workers", table: workers, column: workers.id, ids: ids(plan.workers) },
    {
      label: "worker_enrollments",
      table: workerEnrollments,
      column: workerEnrollments.id,
      ids: ids(plan.workerEnrollments),
    },
    {
      label: "e2ee_worker_keys",
      table: e2eeWorkerKeys,
      column: e2eeWorkerKeys.workerId,
      ids: plan.e2eeWorkerKeys.map((row) => row.workerId),
    },
    {
      label: "e2ee_worker_pairings",
      table: e2eeWorkerPairings,
      column: e2eeWorkerPairings.id,
      ids: ids(plan.e2eeWorkerPairings),
    },
    {
      label: "e2ee_legacy_custody",
      table: e2eeLegacyCustody,
      column: e2eeLegacyCustody.id,
      ids: [...ids(plan.legacyCustody), ...plan.custodyPayloads.map((row) => row.id)],
    },
    // Tables without a plan id list still block a strict import when non-empty.
    { label: "project_folders", table: projectFolders, ids: [] },
    { label: "workspace_settings", table: workspaceSettings, ids: [] },
    { label: "user_preferences", table: userPreferences, ids: [] },
    { label: "e2ee_trust_stores", table: e2eeTrustStores, ids: [] },
    { label: "credential_limits", table: credentialLimits, ids: [] },
    { label: "workspace_default_mcp_servers", table: workspaceDefaultMcpServers, ids: [] },
    { label: "chat_mcp_servers", table: chatMcpServers, ids: [] },
    { label: "chat_members", table: chatMembers, ids: [] },
    { label: "chat_files", table: chatFiles, ids: [] },
    { label: "telemetry_toolset_tools", table: telemetryToolsetTools, ids: [] },
  ];
}

async function checkTarget(
  db: Database,
  plan: ImportPlan,
  allowNonempty: boolean,
): Promise<ImportIssue[]> {
  const issues: ImportIssue[] = [];
  for (const { label, table, column, ids } of writeTables(plan)) {
    if (!allowNonempty) {
      const [row] = await db.select({ n: count() }).from(table);
      if ((row?.n ?? 0) > 0) {
        issues.push({
          where: label,
          message: `target table ${label} is not empty (${row?.n} rows); import into a fresh database or pass --allow-nonempty`,
        });
        continue;
      }
    }
    if (column && ids.length > 0) {
      const existing = await existingIds(db, table, column, ids);
      if (existing.size > 0) {
        issues.push({
          where: label,
          message: `${existing.size} imported id(s) already exist in target table ${label}`,
        });
      }
    }
  }
  return issues;
}

async function insertAll(tx: Database, plan: ImportPlan): Promise<void> {
  await insertMany(plan.users, (chunk) => tx.insert(user).values(chunk));
  await insertMany(plan.authors, (chunk) => tx.insert(authors).values(chunk));
  await insertMany(plan.models, (chunk) => tx.insert(models).values(chunk));
  await insertMany(plan.accounts, (chunk) => tx.insert(account).values(chunk));
  await insertMany(plan.sessions, (chunk) => tx.insert(session).values(chunk));
  await insertMany(plan.verifications, (chunk) => tx.insert(verification).values(chunk));
  await insertMany(plan.workspaces, (chunk) => tx.insert(workspaces).values(chunk));
  await insertMany(plan.workspaceMembers, (chunk) => tx.insert(workspaceMembers).values(chunk));
  await insertMany(plan.projects, (chunk) => tx.insert(projects).values(chunk));
  await insertMany(plan.workspaceSettings, (chunk) => tx.insert(workspaceSettings).values(chunk));
  await insertMany(plan.identities, (chunk) => tx.insert(e2eeIdentities).values(chunk));
  await insertMany(plan.keyBundles, (chunk) => tx.insert(e2eeKeyBundles).values(chunk));
  await insertMany(plan.trustStores, (chunk) => tx.insert(e2eeTrustStores).values(chunk));
  await insertMany(plan.workspaceEpochs, (chunk) => tx.insert(e2eeWorkspaceEpochs).values(chunk));
  await insertMany(plan.workspaceGrants, (chunk) => tx.insert(e2eeWorkspaceGrants).values(chunk));
  await insertMany(plan.rosters, (chunk) => tx.insert(e2eeRosters).values(chunk));
  await insertMany(plan.invites, (chunk) => tx.insert(e2eeInvites).values(chunk));
  await insertMany(plan.phrases, (chunk) => tx.insert(e2eePhrases).values(chunk));
  await insertMany(plan.joinRequests, (chunk) => tx.insert(e2eeJoinRequests).values(chunk));
  await insertMany(plan.workspaceProviders, (chunk) => tx.insert(workspaceProviders).values(chunk));
  await insertMany(plan.workspaceCredentials, (chunk) =>
    tx.insert(workspaceCredentials).values(chunk),
  );
  await insertMany(plan.credentialLimits, (chunk) => tx.insert(credentialLimits).values(chunk));
  // `api_keys.worker_id` and `workers.gateway_key_id` reference each other: insert workers
  // unlinked, then keys, then link the gateway keys.
  await insertMany(plan.workers, (chunk) =>
    tx.insert(workers).values(chunk.map((worker) => ({ ...worker, gatewayKeyId: null }))),
  );
  await insertMany(plan.apiKeys, (chunk) => tx.insert(apiKeys).values(chunk));
  for (const worker of plan.workers) {
    if (worker.gatewayKeyId === null) continue;
    await tx
      .update(workers)
      .set({ gatewayKeyId: worker.gatewayKeyId })
      .where(eq(workers.id, worker.id));
  }
  await insertMany(plan.workerEnrollments, (chunk) => tx.insert(workerEnrollments).values(chunk));
  await insertMany(plan.e2eeWorkerKeys, (chunk) => tx.insert(e2eeWorkerKeys).values(chunk));
  await insertMany(plan.e2eeWorkerPairings, (chunk) => tx.insert(e2eeWorkerPairings).values(chunk));
  await insertMany(plan.projectFolders, (chunk) => tx.insert(projectFolders).values(chunk));
  await insertMany(plan.mcpServers, (chunk) => tx.insert(mcpServers).values(chunk));
  await insertMany(plan.workspaceDefaultMcpServers, (chunk) =>
    tx.insert(workspaceDefaultMcpServers).values(chunk),
  );
  await insertMany(plan.chats, (chunk) => tx.insert(chats).values(chunk));
  await insertMany(plan.chatMembers, (chunk) => tx.insert(chatMembers).values(chunk));
  await insertMany(plan.chatMcpServers, (chunk) => tx.insert(chatMcpServers).values(chunk));
  await insertMany(plan.e2eeCapsules, (chunk) => tx.insert(e2eeCapsules).values(chunk));
  await insertMany(plan.chatMessages, (chunk) => tx.insert(chatMessages).values(chunk));
  await insertMany(plan.e2eeChatKeys, (chunk) => tx.insert(e2eeChatKeys).values(chunk));
  await insertMany(plan.e2eeChatKeyWraps, (chunk) => tx.insert(e2eeChatKeyWraps).values(chunk));
  await insertMany(plan.files, (chunk) => tx.insert(files).values(chunk));
  await insertMany(plan.chatFiles, (chunk) => tx.insert(chatFiles).values(chunk));
  await insertMany(plan.chatCompletions, (chunk) => tx.insert(chatCompletions).values(chunk));
  await insertMany(plan.limitEvents, (chunk) => tx.insert(limitEvents).values(chunk));
  await insertMany(plan.telemetryBlobs, (chunk) => tx.insert(telemetryBlobs).values(chunk));
  await insertMany(plan.telemetryToolsetTools, (chunk) =>
    tx.insert(telemetryToolsetTools).values(chunk),
  );
  await insertMany(plan.telemetryNodes, (chunk) => tx.insert(telemetryNodes).values(chunk));
  await insertMany(plan.telemetrySessions, (chunk) => tx.insert(telemetrySessions).values(chunk));
  await insertMany(plan.telemetryRequests, (chunk) => tx.insert(telemetryRequests).values(chunk));
  await insertMany(plan.telemetryDestinations, (chunk) =>
    tx.insert(telemetryDestinations).values(chunk),
  );
  await insertMany(plan.acpAgents, (chunk) => tx.insert(acpAgents).values(chunk));
  await insertMany(plan.acpModelPrices, (chunk) => tx.insert(acpModelPrices).values(chunk));
  await insertMany(plan.acpUsage, (chunk) => tx.insert(acpUsage).values(chunk));
  await insertMany(plan.notifications, (chunk) => tx.insert(notifications).values(chunk));
  await insertMany(plan.pushSubscriptions, (chunk) => tx.insert(pushSubscriptions).values(chunk));
  await insertMany(plan.userPreferences, (chunk) => tx.insert(userPreferences).values(chunk));
  await insertMany(plan.secrets, (chunk) => tx.insert(secrets).values(chunk));
  await insertMany(plan.secretEvents, (chunk) => tx.insert(secretEvents).values(chunk));
  await insertMany(plan.logEvents, (chunk) => tx.insert(logEvents).values(chunk));
  await insertMany(plan.legacyCustody, (chunk) => tx.insert(e2eeLegacyCustody).values(chunk));
}

/**
 * Post-load verification (T11.5): every imported id is present, every written blob is readable,
 * and (when a store is given) every imported secret decrypts under the target keyring. Data rows
 * are matched by id, so verification is exact even when the target was allowed to be non-empty.
 */
async function verifyLoad(
  db: Database,
  blobs: Blobs,
  plan: ImportPlan,
  secretStore: SecretStore | undefined,
): Promise<string[]> {
  const failures: string[] = [];
  for (const { label, table, column, ids } of writeTables(plan)) {
    if (!column || ids.length === 0) continue;
    const found = await existingIds(db, table, column, ids);
    if (found.size !== ids.length) {
      failures.push(`${label}: ${ids.length - found.size} imported row(s) missing after load`);
    }
  }
  for (const blob of plan.blobsToWrite) {
    if (!(await blobs.hasItem(blob.id))) {
      failures.push(`files: blob ${blob.id} missing after load`);
    }
  }
  if (secretStore) {
    let undecryptable = 0;
    for (const secret of plan.secrets) {
      try {
        const result = await secretStore.get(db, {
          namespace: secret.namespace as SecretNamespace,
          name: secret.name,
        });
        if (!result.ok) undecryptable++;
      } catch {
        undecryptable++;
      }
    }
    if (undecryptable > 0) {
      failures.push(`secrets: ${undecryptable} imported secret(s) do not decrypt`);
    }
  }
  return failures;
}

export type RunImportOptions = {
  db: Database;
  blobs: Blobs;
  /** Import into a non-empty target (primary-key collisions still refuse). */
  allowNonempty?: boolean;
  /** When set, every imported secret must decrypt in post-load verification. */
  secretStore?: SecretStore;
};

/**
 * Executes a planned import: refuses on any planning issue or target problem before writing,
 * writes blobs, inserts all rows in one transaction, then verifies. Returns the report.
 */
export async function runImport(
  planned: PlannedImport,
  options: RunImportOptions,
): Promise<ImportReport> {
  if (planned.issues.length > 0) {
    throw new ImportRefusedError(planned.issues);
  }
  if (planned.plan.custodyPayloads.length > 0 && !options.secretStore) {
    throw new ImportRefusedError([
      {
        where: "e2ee_legacy_custody",
        message:
          "legacy plaintext must be custody-sealed during import, which requires a Secret Store keyring (SECRET_STORE_KEYS)",
      },
    ]);
  }
  const { db, blobs } = options;
  const targetIssues = await checkTarget(db, planned.plan, options.allowNonempty ?? false);
  if (targetIssues.length > 0) {
    throw new ImportRefusedError(targetIssues);
  }

  // Only blobs this run created are cleaned up on failure: with `--allow-nonempty` an id may
  // already exist in the store, and deleting it would destroy a pre-existing file.
  const written: string[] = [];
  try {
    for (const blob of planned.plan.blobsToWrite) {
      const existed = await blobs.hasItem(blob.id);
      await blobs.setItemRaw(blob.id, blob.bytes);
      if (!existed) written.push(blob.id);
    }
    await db.transaction(async (tx) => {
      await insertAll(tx, planned.plan);
      // Custody-seal legacy plaintext inside the same transaction (seed row included): the
      // imported seed when the export carried one, a fresh pair otherwise.
      if (planned.plan.custodyPayloads.length > 0) {
        const store = options.secretStore as NonNullable<RunImportOptions["secretStore"]>;
        const key = await loadOrCreateCustodyKey(store, tx);
        const rows = [];
        for (const payload of planned.plan.custodyPayloads) {
          const sealed = await sealCustodyBox(key, {
            table: payload.tableName,
            record: payload.recordId,
            workspace: payload.workspaceId ?? undefined,
            plaintext: payload.plaintext,
          });
          rows.push({
            id: payload.id,
            workspaceId: payload.workspaceId,
            chatId: payload.chatId,
            userId: payload.userId,
            tableName: payload.tableName,
            recordId: payload.recordId,
            kind: "custody",
            keyId: sealed.keyId,
            epoch: sealed.epoch,
            box: Buffer.from(sealed.box),
          });
        }
        await insertMany(rows, (chunk) => tx.insert(e2eeLegacyCustody).values(chunk));
      }
    });
  } catch (error) {
    for (const id of written) {
      await blobs.removeItem(id).catch(() => {});
    }
    throw error;
  }

  const failures = await verifyLoad(db, blobs, planned.plan, options.secretStore);
  if (failures.length > 0) {
    throw new Error(
      "import verification failed after the rows were committed; wipe the target database and rerun:\n" +
        failures.map((failure) => `  - ${failure}`).join("\n"),
    );
  }

  return buildReport(planned);
}
