import type { ProviderPricing, ProviderSnapshot } from "contracts/gateway/provider";
import type { AlertState, CredentialBudget, Meter } from "contracts/limits/meters";
import type { LimitSettings } from "contracts/limits/settings";
import type { ProviderRouting } from "contracts/routing/settings";

import { limitAdapter } from "gateway/limits/adapters";
import {
  creationDate,
  msDate,
  optBool,
  optNumber,
  optObject,
  optString,
  reqBool,
  reqNumber,
  reqObject,
  reqString,
  rowWhere,
  tableRows,
} from "./convex-export";
import { addIssue, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * Gateway configurations, credentials and their limit snapshots, API keys, completion usage and
 * limit events. Snapshots and meters copy as JSON documents (the Convex validators and the
 * server contracts are the same shapes); a configuration row the backfill left without a
 * snapshot is rebuilt from the exported global catalogue, mirroring the Convex backfill.
 * Credentials that predate limit tracking get a fresh snapshot row so polling covers them, as
 * the Convex `credentialLimits` migration did. Worker API keys import with their Worker
 * (`workerId`; the SHA-512 hash form is unchanged), so a recovered Worker keeps its Gateway key.
 */

function asArray(ctx: ImportContext, where: string, field: string, value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    addIssue(ctx, where, `${field} must be an array`);
    return [];
  }
  return value;
}

const LIMIT_EVENT_KINDS = [
  "limit_low",
  "limit_critical",
  "limit_exhausted",
  "limit_reset",
  "credential_expired",
  "credential_restored",
  "poll_failed",
] as const;

function synthesizeSnapshot(ctx: ImportContext, slug: string): Record<string, unknown> | undefined {
  const catalogue = tableRows(ctx.data, "providers").find((row) => row.slug === slug);
  if (!catalogue) return undefined;
  const models = catalogue.models;
  if (!Array.isArray(models)) return undefined;
  const withTiers = models.map((model) => {
    if (typeof model !== "object" || model === null) return model;
    const record = model as Record<string, unknown>;
    const configured = Array.isArray(record.service_tiers) ? record.service_tiers : [];
    const standard = configured.find(
      (tier) =>
        typeof tier === "object" &&
        tier !== null &&
        (tier as Record<string, unknown>).id === "default",
    ) as Record<string, unknown> | undefined;
    return {
      ...record,
      service_tiers: [
        {
          ...standard,
          id: "default",
          source: standard?.source ?? "base",
          pricing: standard?.pricing ?? record.pricing,
        },
        ...configured.filter(
          (tier) =>
            typeof tier !== "object" ||
            tier === null ||
            (tier as Record<string, unknown>).id !== "default",
        ),
      ],
    };
  });
  return {
    slug: catalogue.slug,
    name: catalogue.name,
    npm: catalogue.npm,
    env: catalogue.env,
    models: withTiers,
    ...(catalogue.catalogue_provider === undefined
      ? {}
      : { catalogue_provider: catalogue.catalogue_provider }),
    ...(catalogue.credential_type === undefined
      ? {}
      : { credential_type: catalogue.credential_type }),
    ...(catalogue.oauth_flow === undefined ? {} : { oauth_flow: catalogue.oauth_flow }),
    ...(catalogue.doc === undefined ? {} : { doc: catalogue.doc }),
    ...(catalogue.api === undefined ? {} : { api: catalogue.api }),
  };
}

export function mapProviders(ctx: ImportContext): void {
  const seen = new Set<string>();
  for (const row of tableRows(ctx.data, "workspace_configurations")) {
    const where = rowWhere("workspace_configurations", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const slug = reqString(row, where, "provider");
      const key = `${workspaceId}\0${slug}`;
      if (seen.has(key)) {
        addIssue(ctx, where, `duplicate configuration for provider ${slug}`);
        return;
      }
      seen.add(key);
      let snapshot = optObject(row, where, "snapshot");
      if (snapshot === undefined) {
        snapshot = synthesizeSnapshot(ctx, slug);
        if (snapshot === undefined) {
          addIssue(ctx, where, `provider ${slug} has no snapshot and no catalogue row`);
          return;
        }
        noteRepair(ctx, "provider snapshots rebuilt from the catalogue");
      }
      if (snapshot.slug !== slug) {
        addIssue(
          ctx,
          where,
          `snapshot slug ${String(snapshot.slug)} does not match provider ${slug}`,
        );
        return;
      }
      const deletedAt = optNumber(row, where, "deletedAt");
      ctx.plan.workspaceProviders.push({
        id: row._id,
        workspaceId,
        slug,
        enabled: reqBool(row, where, "enabled"),
        snapshot: snapshot as ProviderSnapshot,
        routing: (optObject(row, where, "routing") ?? null) as ProviderRouting | null,
        deletedAt: deletedAt === undefined ? null : msDate(deletedAt),
        createdAt: creationDate(row),
      });
    });
  }
}

export function stringRecord(
  ctx: ImportContext,
  where: string,
  field: string,
  value: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") {
      addIssue(ctx, where, `${field}.${key} must be a string`);
      return out;
    }
    out[key] = item;
  }
  return out;
}

export function mapCredentials(ctx: ImportContext): void {
  const providers = new Set(
    ctx.plan.workspaceProviders.map((row) => `${row.workspaceId}\0${row.slug}`),
  );
  const credentialWorkspace = new Map<string, string>();
  for (const row of tableRows(ctx.data, "workspace_credentials")) {
    const where = rowWhere("workspace_credentials", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      const slug = reqString(row, where, "provider");
      if (!providers.has(`${workspaceId}\0${slug}`)) {
        addIssue(ctx, where, `provider ${slug} is not configured in workspace ${workspaceId}`);
        return;
      }
      const priority = optNumber(row, where, "priority") ?? 0;
      const weight = optNumber(row, where, "weight") ?? 1;
      if (!Number.isInteger(priority) || !Number.isInteger(weight)) {
        addIssue(ctx, where, "priority and weight must be integers");
        return;
      }
      credentialWorkspace.set(row._id, workspaceId);
      ctx.plan.workspaceCredentials.push({
        id: row._id,
        workspaceId,
        provider: slug,
        preview: stringRecord(ctx, where, "preview", reqObject(row, where, "preview")),
        label: optString(row, where, "label") ?? null,
        enabled: optBool(row, where, "enabled", true),
        // Pre-pool credentials named their secret after the provider slug.
        secretName: optString(row, where, "secretName") ?? slug,
        account: optString(row, where, "account") ?? null,
        priority,
        weight,
        budget: (optObject(row, where, "budget") ?? null) as CredentialBudget | null,
        limitKeyPreview: optString(row, where, "limitKeyPreview") ?? null,
        createdAt: creationDate(row),
      });
    });
  }

  const withLimits = new Set<string>();
  for (const row of tableRows(ctx.data, "credential_limits")) {
    const where = rowWhere("credential_limits", row);
    mapRow(ctx, where, () => {
      const credentialId = reqString(row, where, "credential");
      const workspaceId = credentialWorkspace.get(credentialId);
      if (workspaceId === undefined) {
        noteRepair(ctx, "credential limit snapshots dropped (credential missing)");
        return;
      }
      const rowWorkspace = reqString(row, where, "workspace");
      if (rowWorkspace !== workspaceId) {
        addIssue(ctx, where, "snapshot workspace does not match its credential");
        return;
      }
      withLimits.add(credentialId);
      const at = (field: string) => {
        const value = optNumber(row, where, field);
        return value === undefined ? null : msDate(value);
      };
      ctx.plan.credentialLimits.push({
        credentialId,
        workspaceId,
        provider: reqString(row, where, "provider"),
        meters: asArray(ctx, where, "meters", row.meters) as Meter[],
        plan: optString(row, where, "plan") ?? null,
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
        passiveAt: at("passiveAt"),
        polledAt: at("polledAt"),
        pollAttemptAt: at("pollAttemptAt"),
        nextPollAt: at("nextPollAt"),
        pollError: (optObject(row, where, "pollError") ?? null) as {
          message: string;
          status?: number;
          at: number;
        } | null,
        pollFailures: optNumber(row, where, "pollFailures") ?? 0,
        alerts: asArray(ctx, where, "alerts", row.alerts) as AlertState[],
        expiredAt: at("expiredAt"),
        budgetResetsAt: at("budgetResetsAt"),
        budgetPendingAt: at("budgetPendingAt"),
      });
    });
  }

  // Credentials added before limit tracking have no snapshot row; create one so the poll task
  // covers present-day pollable providers immediately (the Convex credentialLimits migration).
  const snapshotByProvider = new Map(
    ctx.plan.workspaceProviders.map((row) => [`${row.workspaceId}\0${row.slug}`, row.snapshot]),
  );
  for (const credential of ctx.plan.workspaceCredentials) {
    if (withLimits.has(credential.id)) continue;
    const snapshot = snapshotByProvider.get(`${credential.workspaceId}\0${credential.provider}`);
    const pollable = snapshot !== undefined && limitAdapter(snapshot)?.poll !== undefined;
    ctx.plan.credentialLimits.push({
      credentialId: credential.id,
      workspaceId: credential.workspaceId,
      provider: credential.provider,
      meters: [],
      plan: null,
      updatedAt: credential.createdAt ?? new Date(ctx.now),
      passiveAt: null,
      polledAt: null,
      pollAttemptAt: null,
      nextPollAt: pollable ? new Date(ctx.now) : null,
      pollError: null,
      pollFailures: 0,
      alerts: [],
      expiredAt: null,
      budgetResetsAt: null,
      budgetPendingAt: null,
    });
    noteRepair(ctx, "credential limit snapshots created");
  }
}

export function mapApiKeys(ctx: ImportContext): void {
  const hashes = new Set<string>();
  for (const row of tableRows(ctx.data, "api_keys")) {
    const where = rowWhere("api_keys", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      let workerId: string | null = null;
      const workerRaw = optString(row, where, "worker");
      if (workerRaw !== undefined) {
        if (ctx.workerWorkspaces.get(workerRaw) !== workspaceId) {
          noteRepair(ctx, "Worker API keys dropped (worker missing or foreign)");
          return;
        }
        workerId = workerRaw;
      }
      const hash = reqString(row, where, "hash");
      if (hashes.has(hash)) {
        addIssue(ctx, where, "duplicate API key hash");
        return;
      }
      hashes.add(hash);
      const telemetry = row.telemetry;
      if (telemetry !== undefined && telemetry !== "off") {
        addIssue(ctx, where, `unknown API key telemetry mode ${String(telemetry)}`);
        return;
      }
      const revokedAt = optNumber(row, where, "revokedAt");
      ctx.plan.apiKeys.push({
        id: row._id,
        workspaceId,
        name: reqString(row, where, "name"),
        hash,
        preview: optString(row, where, "preview") ?? null,
        revokedAt: revokedAt === undefined ? null : msDate(revokedAt),
        workerId,
        telemetry: telemetry === "off" ? "off" : "workspace",
        createdAt: creationDate(row),
      });
      ctx.importedApiKeyIds.add(row._id);
    });
  }
}

type CompletionAttribution = {
  credentialId: string | null;
  apiKeyId: string | null;
  chatId: string | null;
  userId: string | null;
};

/**
 * Resolves a completion's credential, API key, chat and user attribution against the imported
 * rows. Anything missing or belonging to another workspace reads as `null` (counted), mirroring
 * `recordCompletion`'s rule that a removed credential leaves the recorded usage unattributed.
 */
function completionAttribution(
  ctx: ImportContext,
  where: string,
  workspaceId: string,
  credentialWorkspaces: ReadonlyMap<string, string>,
  row: Record<string, unknown>,
  request: Record<string, unknown>,
  bill: Record<string, unknown>,
): CompletionAttribution {
  let credentialId: string | null = null;
  if (typeof request.credential === "string") {
    if (credentialWorkspaces.get(request.credential) === workspaceId) {
      credentialId = request.credential;
    } else {
      noteRepair(ctx, "completion credentials nulled (missing or foreign)");
    }
  }

  let apiKeyId: string | null = null;
  if (typeof bill.apiKey === "string") {
    if (ctx.importedApiKeyIds.has(bill.apiKey)) {
      apiKeyId = bill.apiKey;
    } else {
      noteRepair(ctx, "completion API keys nulled (dropped Worker key or missing)");
    }
  }

  let chatId: string | null = null;
  if (typeof row.chatId === "string") {
    const meta = ctx.chatMeta.get(row.chatId);
    if (meta !== undefined && meta.workspaceId === workspaceId) {
      chatId = row.chatId;
    } else {
      noteRepair(ctx, "completion chats nulled (missing or foreign)");
    }
  }
  const userIdRaw = optString(row, where, "userId");
  const userId = userIdRaw !== undefined && ctx.userIds.has(userIdRaw) ? userIdRaw : null;
  if (userIdRaw !== undefined && userId === null) {
    noteRepair(ctx, "completion users nulled (user missing)");
  }
  return { credentialId, apiKeyId, chatId, userId };
}

export function mapCompletions(ctx: ImportContext): void {
  const credentialWorkspaces = new Map(
    ctx.plan.workspaceCredentials.map((credential) => [credential.id, credential.workspaceId]),
  );
  for (const row of tableRows(ctx.data, "chat_completions")) {
    const where = rowWhere("chat_completions", row);
    mapRow(ctx, where, () => {
      const bill = reqObject(row, where, "bill");
      const request = reqObject(row, where, "request");
      const response = reqObject(row, where, "response");
      let workspaceId =
        typeof bill.workspace === "string" && ctx.workspaceOwners.has(bill.workspace)
          ? bill.workspace
          : undefined;
      if (workspaceId === undefined && typeof row.chatId === "string") {
        const meta = ctx.chatMeta.get(row.chatId);
        if (meta && ctx.workspaceOwners.has(meta.workspaceId)) {
          workspaceId = meta.workspaceId;
          noteRepair(ctx, "completion workspaces derived from their chat");
        }
      }
      if (workspaceId === undefined && typeof bill.balance === "string") {
        const owner = ctx.balanceOwners.get(bill.balance);
        const derived = owner === undefined ? undefined : ctx.workspaceByOwner.get(owner);
        if (derived !== undefined) {
          workspaceId = derived;
          noteRepair(ctx, "completion workspaces derived from the balance owner");
        }
      }
      if (workspaceId === undefined) {
        noteRepair(ctx, "completions dropped (no workspace attribution)");
        return;
      }
      const modelId = typeof request.model === "string" ? request.model : undefined;
      if (modelId === undefined || !ctx.modelIds.has(modelId)) {
        // Catalogue rows were pruned after these completions ran; history drops, counted.
        noteRepair(ctx, "completions dropped (model missing from catalogue)");
        return;
      }
      const usage = reqObject(response, where, "usage");
      const pricing = reqObject(response, where, "pricing");
      const usageDetails = reqObject(usage, where, "prompt_tokens_details");
      const reasoningDetails = reqObject(usage, where, "completion_tokens_details");
      const pricingDetails = reqObject(pricing, where, "prompt_tokens_details");
      const num = (record: Record<string, unknown>, field: string) => {
        const value = record[field];
        if (value === undefined || value === null) return null;
        if (typeof value !== "number" || !Number.isFinite(value)) {
          addIssue(ctx, where, `${field} must be a number`);
          return null;
        }
        return value;
      };

      const { credentialId, apiKeyId, chatId, userId } = completionAttribution(
        ctx,
        where,
        workspaceId,
        credentialWorkspaces,
        row,
        request,
        bill,
      );

      ctx.plan.chatCompletions.push({
        id: row._id,
        workspaceId,
        apiKeyId,
        chatId,
        userId,
        clientSession: optString(row, where, "clientSession") ?? null,
        provider: reqString(request, where, "provider"),
        credentialId,
        modelId,
        streamed: reqBool(request, where, "streamed"),
        canceled: reqBool(request, where, "canceled"),
        requestedServiceTier:
          typeof request.requestedServiceTier === "string" ? request.requestedServiceTier : null,
        inferenceMode: typeof request.inferenceMode === "string" ? request.inferenceMode : null,
        quoteSource: typeof request.quoteSource === "string" ? request.quoteSource : null,
        quote: (request.quote ?? null) as ProviderPricing | null,
        genId: reqString(response, where, "genId"),
        providerGenId: reqString(response, where, "providerGenId"),
        promptTokens: reqNumber(usage, where, "prompt_tokens"),
        completionTokens: reqNumber(usage, where, "completion_tokens"),
        reasoningTokens: num(reasoningDetails, "reasoning_tokens"),
        cachedTokens: num(usageDetails, "cached_tokens"),
        writtenCacheTokens: num(usageDetails, "written_cache_tokens"),
        writtenCacheTokens1h: num(usageDetails, "written_cache_tokens_1h"),
        ttftMs: reqNumber(response, where, "ttft"),
        genTimeMs: reqNumber(response, where, "gen_time"),
        finishReason: reqString(response, where, "finish_reason"),
        servedServiceTier:
          typeof response.servedServiceTier === "string" ? response.servedServiceTier : null,
        servedQuote: (response.servedQuote ?? null) as ProviderPricing | null,
        promptCost: num(pricing, "prompt_tokens"),
        completionCost: num(pricing, "completion_tokens"),
        cacheReadCost: num(pricingDetails, "cached_tokens"),
        cacheWriteCost: num(pricingDetails, "written_cache_tokens"),
        cacheWrite1hCost: num(pricingDetails, "written_cache_tokens_1h"),
        estimatedCost: num(pricing, "estimatedCost"),
        reportedCost: num(pricing, "reportedCost"),
        upstreamInferenceCost: (() => {
          const details = pricing.cost_details;
          if (typeof details !== "object" || details === null || Array.isArray(details)) {
            return null;
          }
          return num(details as Record<string, unknown>, "upstream_inference_cost");
        })(),
        cost: num(pricing, "cost"),
        createdAt: creationDate(row),
      });
    });
  }
}

export function mapLimitEvents(ctx: ImportContext): void {
  const credentialWorkspaces = new Map(
    ctx.plan.workspaceCredentials.map((credential) => [credential.id, credential.workspaceId]),
  );
  for (const row of tableRows(ctx.data, "limit_events")) {
    const where = rowWhere("limit_events", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const kind = reqString(row, where, "kind");
      if (!(LIMIT_EVENT_KINDS as readonly string[]).includes(kind)) {
        addIssue(ctx, where, `unknown limit event kind ${kind}`);
        return;
      }
      let credentialId: string | null = null;
      if (typeof row.credential === "string") {
        if (credentialWorkspaces.get(row.credential) === workspaceId) {
          credentialId = row.credential;
        } else {
          noteRepair(ctx, "limit event credentials nulled (missing or foreign)");
        }
      }
      const meter = optObject(row, where, "meter");
      const previous = optObject(row, where, "previous");
      ctx.plan.limitEvents.push({
        id: row._id,
        workspaceId,
        kind: kind as (typeof LIMIT_EVENT_KINDS)[number],
        provider: reqString(row, where, "provider"),
        providerName: reqString(row, where, "providerName"),
        credentialId,
        credentialName: reqString(row, where, "credentialName"),
        meter: (meter ?? null) as Meter | null,
        previous: (previous ?? null) as Meter | null,
        threshold: optNumber(row, where, "threshold") ?? null,
        status: optNumber(row, where, "status") ?? null,
        message: reqString(row, where, "message"),
        snapshot: reqObject(row, where, "snapshot") as {
          meters: Meter[];
          plan?: string;
        },
        settings: reqObject(row, where, "settings") as LimitSettings,
        occurredAt: msDate(reqNumber(row, where, "occurredAt")),
      });
    });
  }
}
