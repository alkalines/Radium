import { inferModelAuthor, modelKey } from "contracts/acp/models";
import { isTurnCovered, localAgentName, utcDay } from "contracts/usage/local";
import { and, asc, desc, eq, gte, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { visibleIn } from "chatroom/chats/access";
import { acpAgents, acpAgentSessions, acpSessions } from "agent-runtime/db/schema/acp";
import { chats } from "platform/db/schema/chats";
import { apiKeys, chatCompletions, models, workspaceCredentials } from "gateway/db/schema/gateway";
import { projects } from "platform/db/schema/projects";
import { acpUsage, localUsage } from "agent-runtime/db/schema/usage";
import { projectFolders } from "platform/db/schema/workers";
import { credentialDisplayName } from "gateway/credentials";
import type { Database } from "platform/ports/types";
import { agentModelName, normalizeAcpUsage } from "agent-runtime/usage/models";

/*
 * Owner-only usage reads (`usage.activity`, `usage.generations`). Costs are historical estimates,
 * never billing. Chatroom privacy applies: Gateway completions and ACP turns of a chat the owner
 * cannot see (another member's personal chat, an unpicked shared chat) are excluded everywhere.
 */

/** Rows aggregated per source; older rows in a busier window are dropped and flagged. */
const WINDOW_LIMIT = 2000;
/** Distinct Gateway client session ids resolved to an agent session per read. */
const SESSION_LOOKUP_LIMIT = 200;
/** ACP agent definitions read per workspace to name harnesses. */
const AGENT_DEFINITIONS_MAX = 100;
/** Generations per read. */
export const GENERATIONS_MAX = 200;
export const GENERATIONS_DEFAULT = 100;

/** Project buckets besides real Projects: unfiled sessions, Gateway calls with no chat. */
export const NO_PROJECT = "none";
const OUTSIDE_CHATROOM = "outside";
const UNATTRIBUTED_KEY = "unattributed";

const totalsSchema = z.object({
  /** Gateway calls. */
  requests: z.number(),
  /** ACP prompt turns Radium priced. */
  turns: z.number(),
  /** Distinct local CLI sessions (ccusage). */
  sessions: z.number(),
  tokens: z.number(),
  cost: z.number(),
});
type Totals = z.infer<typeof totalsSchema>;

export const activityInputSchema = z.object({
  /** Epoch ms; the window runs from here to now. */
  since: z.number().int().min(0).max(8_640_000_000_000_000),
  /** `gateway` leaves out ACP turns and local CLI usage. */
  sources: z.enum(["all", "gateway"]).optional(),
  /** A Project id, or `none` for unfiled sessions. */
  project: z.string().min(1).max(64).optional(),
});

export const activityOutputSchema = z.object({
  summary: z.object({
    spend: z.number(),
    gatewayCost: z.number(),
    /** Agents: ACP turns and coding-CLI usage, wherever the session ran. */
    agentCost: z.number(),
    unknownCostRequests: z.number(),
    unknownCostTurns: z.number(),
    pendingTurns: z.number(),
    requests: z.number(),
    agentTurns: z.number(),
    localSessions: z.number(),
    promptTokens: z.number(),
    completionTokens: z.number(),
    reasoningTokens: z.number(),
    cachedTokens: z.number(),
    writtenCacheTokens: z.number(),
  }),
  daily: z.array(
    z.object({
      /** UTC day, `YYYY-MM-DD`. */
      date: z.string(),
      cost: z.number(),
      gatewayCost: z.number(),
      agentCost: z.number(),
      requests: z.number(),
      turns: z.number(),
      /** Entries per model id. */
      models: z.record(z.string(), z.number()),
    }),
  ),
  models: z.array(totalsSchema.extend({ id: z.string(), name: z.string() })),
  harnesses: z.array(
    totalsSchema.extend({
      id: z.string(),
      kind: z.enum(["radium", "api", "agent"]),
      agentId: z.string().optional(),
      name: z.string(),
    }),
  ),
  /**
   * `id` is a Project id, `none` (unfiled sessions) or `outside` (Gateway calls without a chat).
   * Project names are sealed: the client decrypts them from the Project list.
   */
  projects: z.array(totalsSchema.extend({ id: z.string(), color: z.string().optional() })),
  apiKeys: z.array(
    z.object({ id: z.string(), name: z.string(), requests: z.number(), cost: z.number() }),
  ),
  /** A window held more rows than one read aggregates; the oldest were left out. */
  truncated: z.boolean(),
});
export type Activity = z.infer<typeof activityOutputSchema>;
export type ActivityInput = z.infer<typeof activityInputSchema>;

export const generationsInputSchema = z.object({
  limit: z.number().int().min(1).max(GENERATIONS_MAX).optional(),
});

export const generationSchema = z.object({
  id: z.string(),
  /** Epoch ms. */
  createdAt: z.number(),
  apiKey: z.object({ name: z.string(), preview: z.string().nullable() }).nullable(),
  provider: z.string(),
  /** Absent when the credential was removed. */
  credentialName: z.string().optional(),
  streamed: z.boolean(),
  canceled: z.boolean(),
  /** Operation kind of the call: chat completion, embedding, or decisions evaluation. */
  kind: z.enum(["completion", "embedding", "decisions"]),
  model: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
  genId: z.string(),
  providerGenId: z.string(),
  /** Time to first token, ms. */
  ttftMs: z.number(),
  /** Generation time, ms. */
  genTimeMs: z.number(),
  finishReason: z.string(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  reasoningTokens: z.number().nullable(),
  cachedTokens: z.number().nullable(),
  /** USD estimate; `null` when a consumed bucket had no published rate. */
  cost: z.number().nullable(),
});

/**
 * Completions of the workspace the owner may see: direct Gateway calls, and Chatroom calls whose
 * chat is visible to the owner (`visibleIn`). Needs `chats` left-joined on `chat_id`.
 */
function ownerVisibleCompletions(workspaceId: string, ownerId: string): SQL {
  return and(
    eq(chatCompletions.workspaceId, workspaceId),
    or(isNull(chatCompletions.chatId), visibleIn(workspaceId, ownerId)),
  )!;
}

/** Newest owner-visible completions with their key, credential and model, in one joined read. */
export async function listGenerations(
  db: Database,
  workspace: { id: string; ownerId: string },
  limit = GENERATIONS_DEFAULT,
): Promise<z.infer<typeof generationSchema>[]> {
  const rows = await db
    .select({
      id: chatCompletions.id,
      createdAt: chatCompletions.createdAt,
      keyName: apiKeys.name,
      keyPreview: apiKeys.preview,
      provider: chatCompletions.provider,
      credentialLabel: workspaceCredentials.label,
      credentialPreview: workspaceCredentials.preview,
      streamed: chatCompletions.streamed,
      canceled: chatCompletions.canceled,
      kind: chatCompletions.kind,
      modelId: models.id,
      modelName: models.name,
      modelSlug: models.slug,
      genId: chatCompletions.genId,
      providerGenId: chatCompletions.providerGenId,
      ttftMs: chatCompletions.ttftMs,
      genTimeMs: chatCompletions.genTimeMs,
      finishReason: chatCompletions.finishReason,
      promptTokens: chatCompletions.promptTokens,
      completionTokens: chatCompletions.completionTokens,
      reasoningTokens: chatCompletions.reasoningTokens,
      cachedTokens: chatCompletions.cachedTokens,
      cost: chatCompletions.cost,
    })
    .from(chatCompletions)
    .innerJoin(models, eq(models.id, chatCompletions.modelId))
    .leftJoin(chats, eq(chats.id, chatCompletions.chatId))
    .leftJoin(apiKeys, eq(apiKeys.id, chatCompletions.apiKeyId))
    .leftJoin(workspaceCredentials, eq(workspaceCredentials.id, chatCompletions.credentialId))
    .where(ownerVisibleCompletions(workspace.id, workspace.ownerId))
    .orderBy(desc(chatCompletions.createdAt), desc(chatCompletions.id))
    .limit(Math.min(Math.max(limit, 1), GENERATIONS_MAX));

  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.getTime(),
    apiKey: row.keyName === null ? null : { name: row.keyName, preview: row.keyPreview },
    provider: row.provider,
    ...(row.credentialPreview
      ? {
          credentialName: credentialDisplayName({
            label: row.credentialLabel,
            preview: row.credentialPreview,
          }),
        }
      : {}),
    streamed: row.streamed,
    canceled: row.canceled,
    kind: row.kind,
    model: { id: row.modelId, name: row.modelName, slug: row.modelSlug },
    genId: row.genId,
    providerGenId: row.providerGenId,
    ttftMs: row.ttftMs,
    genTimeMs: row.genTimeMs,
    finishReason: row.finishReason,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    reasoningTokens: row.reasoningTokens,
    cachedTokens: row.cachedTokens,
    cost: row.cost,
  }));
}

/** One usage fact, already attributed to its harness, project and model. */
type Entry = {
  time: number;
  source: "gateway" | "agent" | "local";
  /** Local only: the session this model's tokens belong to, counted once per breakdown row. */
  session?: string;
  harness: string;
  project: string;
  model: string;
  cost: number | undefined;
  pending: boolean;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  writtenCacheTokens: number;
};

/** Breakdown accumulator; local sessions are a set so a multi-model, multi-day session counts once. */
class Breakdown {
  private readonly rows = new Map<string, Omit<Totals, "sessions"> & { sessions: Set<string> }>();

  add(key: string, entry: Entry) {
    const totals = this.rows.get(key) ?? {
      requests: 0,
      turns: 0,
      sessions: new Set<string>(),
      tokens: 0,
      cost: 0,
    };
    if (entry.source === "gateway") totals.requests += 1;
    else if (entry.source === "agent") totals.turns += 1;
    else if (entry.session) totals.sessions.add(entry.session);
    totals.tokens += entry.promptTokens + entry.completionTokens;
    totals.cost += entry.cost ?? 0;
    this.rows.set(key, totals);
  }

  entries(): Array<[string, Totals]> {
    return [...this.rows].map(([key, { sessions, ...totals }]) => [
      key,
      { ...totals, sessions: sessions.size },
    ]);
  }
}

/** A directory without trailing separators; the root keeps its own. */
function bareDirectory(directory: string) {
  return directory.replace(/[\\/]+$/, "") || directory;
}

/**
 * The ACP agent a ccusage source belongs to, so a CLI's sessions share one harness row whether it
 * ran through Radium or not: a definition whose id is the source (`opencode`) or starts with it
 * (registry `claude-acp`, `codex-acp`), or whose command is that CLI.
 */
function agentForSource(definitions: Array<{ agentId: string; command: string }>, source: string) {
  return definitions.find(
    (definition) =>
      definition.agentId === source ||
      definition.agentId.startsWith(`${source}-`) ||
      definition.command.split(/[\\/]/).pop() === source,
  )?.agentId;
}

/** An agent session as usage attribution needs it: its chat (when Radium opened it), agent, Project. */
type AgentSession = { chatId?: string; agentId?: string; project: string };

/**
 * Aggregated workspace usage for the owner only; members have no general Gateway access. Gateway
 * completions and, unless `sources` is `gateway`, agent usage (ACP turns and coding-CLI usage
 * ccusage reads on Workers, wherever the session ran), broken down by day, model, harness (the
 * built-in Radium agent, direct Gateway API clients, each agent) and Project (current filing, or a
 * CLI session's folder; `none` for unfiled sessions, `outside` for Gateway calls without a chat).
 *
 * An ACP session's usage comes from its local rows once ccusage has read them and from Radium's
 * priced turns otherwise (`isTurnCovered`), per session, so CLIs ccusage cannot read still count
 * and nothing counts twice. Direct Gateway calls an agent tagged with its session id are exact
 * and replace that session's local rows and turns for their UTC day. Each source is read to
 * {@link WINDOW_LIMIT} newest rows; `truncated` says a window held more. `project` narrows every
 * figure.
 */
export async function loadActivity(
  db: Database,
  workspace: { id: string; ownerId: string },
  input: ActivityInput,
): Promise<Activity> {
  const workspaceId = workspace.id;
  const since = new Date(input.since);
  const includeAgents = input.sources !== "gateway";

  // Each source reads one row beyond the cap so the owner can see the window was cut.
  const [completionRows, turnRows, localRows, definitions] = await Promise.all([
    db
      .select({
        createdAt: chatCompletions.createdAt,
        chatId: chatCompletions.chatId,
        projectId: chats.projectId,
        clientSession: chatCompletions.clientSession,
        apiKeyId: chatCompletions.apiKeyId,
        modelId: chatCompletions.modelId,
        cost: chatCompletions.cost,
        promptTokens: chatCompletions.promptTokens,
        completionTokens: chatCompletions.completionTokens,
        reasoningTokens: chatCompletions.reasoningTokens,
        cachedTokens: chatCompletions.cachedTokens,
        writtenCacheTokens: chatCompletions.writtenCacheTokens,
      })
      .from(chatCompletions)
      .leftJoin(chats, eq(chats.id, chatCompletions.chatId))
      .where(
        and(
          ownerVisibleCompletions(workspaceId, workspace.ownerId),
          gte(chatCompletions.createdAt, since),
        ),
      )
      .orderBy(desc(chatCompletions.createdAt))
      .limit(WINDOW_LIMIT + 1),
    includeAgents
      ? db
          .select({
            chatId: acpUsage.chatId,
            agentId: acpUsage.agentId,
            endedAt: acpUsage.endedAt,
            model: acpUsage.model,
            tokens: acpUsage.tokens,
            pricing: acpUsage.pricing,
            pricingStatus: acpUsage.pricingStatus,
            cost: acpUsage.cost,
            projectId: chats.projectId,
            sessionId: acpSessions.sessionId,
          })
          .from(acpUsage)
          .innerJoin(chats, eq(chats.id, acpUsage.chatId))
          .leftJoin(acpSessions, eq(acpSessions.chatId, acpUsage.chatId))
          .where(
            and(
              eq(acpUsage.workspaceId, workspaceId),
              gte(acpUsage.endedAt, since),
              visibleIn(workspaceId, workspace.ownerId),
            ),
          )
          .orderBy(desc(acpUsage.endedAt))
          .limit(WINDOW_LIMIT + 1)
      : [],
    includeAgents
      ? db
          .select()
          .from(localUsage)
          .where(
            and(eq(localUsage.workspaceId, workspaceId), gte(localUsage.day, utcDay(input.since))),
          )
          .orderBy(desc(localUsage.day))
          .limit(WINDOW_LIMIT + 1)
      : [],
    db
      .select({ agentId: acpAgents.agentId, name: acpAgents.name, command: acpAgents.command })
      .from(acpAgents)
      .where(eq(acpAgents.workspaceId, workspaceId))
      .limit(AGENT_DEFINITIONS_MAX),
  ]);
  const truncated =
    completionRows.length > WINDOW_LIMIT ||
    turnRows.length > WINDOW_LIMIT ||
    localRows.length > WINDOW_LIMIT;
  const completions = completionRows.slice(0, WINDOW_LIMIT);
  const turnWindow = turnRows.slice(0, WINDOW_LIMIT);
  const localWindow = localRows.slice(0, WINDOW_LIMIT);

  // Agent sessions the window refers to: every local row's, and the newest distinct ids Gateway
  // calls tagged (clients may send a fresh `prompt_cache_key` per call, so the lookup is bounded).
  const sessionIds = new Set(localWindow.map((row) => row.sessionId));
  let gatewayLookups = 0;
  for (const completion of completions) {
    const id = completion.clientSession;
    if (completion.chatId || !id || sessionIds.has(id)) continue;
    if (gatewayLookups++ < SESSION_LOOKUP_LIMIT) sessionIds.add(id);
  }
  const resolveSession = await sessionResolver(db, workspace, [...sessionIds]);

  const harnessOf = (session: AgentSession, source?: string) => {
    const agentId = session.agentId ?? (source ? agentForSource(definitions, source) : undefined);
    if (agentId) return `acp:${agentId}`;
    return source ? `local:${source}` : undefined;
  };

  // Direct Gateway calls a coding agent tagged with its session id are exact, so for that session
  // and UTC day they replace the agent's own records (ccusage rows, turn reports).
  const gatewayDays = new Map<string, Set<string>>();
  for (const completion of completions) {
    if (completion.chatId || !completion.clientSession) continue;
    const days = gatewayDays.get(completion.clientSession) ?? new Set<string>();
    days.add(utcDay(completion.createdAt.getTime()));
    gatewayDays.set(completion.clientSession, days);
  }
  const viaGateway = (sessionId: string | null | undefined, day: string) =>
    !!sessionId && !!gatewayDays.get(sessionId)?.has(day);

  const localByChat = new Map<string, Array<{ day: string; syncedAt: number }>>();
  const localEntries: Array<{ row: (typeof localWindow)[number]; session: AgentSession }> = [];
  // A Gateway call with no Radium session may still match a terminal session ccusage read.
  const localSources = new Map<string, string>();
  for (const row of localWindow) {
    localSources.set(row.sessionId, row.agent);
    if (viaGateway(row.sessionId, row.day)) continue;
    const session = resolveSession(row.sessionId, row.workerId);
    if (!session) continue;
    localEntries.push({ row, session });
    if (session.chatId) {
      const rows = localByChat.get(session.chatId) ?? [];
      rows.push({ day: row.day, syncedAt: row.syncedAt.getTime() });
      localByChat.set(session.chatId, rows);
    }
  }

  // Radium's own turn reports count only where neither ccusage nor the Gateway has the session.
  const turns = turnWindow.filter((turn) => {
    const endedAt = turn.endedAt.getTime();
    return (
      !isTurnCovered(localByChat.get(turn.chatId) ?? [], endedAt) &&
      !viaGateway(turn.sessionId, utcDay(endedAt))
    );
  });

  // Gateway models group by their Radium model; agent usage joins them through a model slug.
  const localModelSlug = (model: string) => {
    const author = model ? inferModelAuthor(model, model) : null;
    return author ? `${author.slug}/${model}` : null;
  };
  const modelIds = new Set(completions.map((completion) => completion.modelId));
  const slugs = new Set<string>();
  for (const turn of turns) if (turn.pricing.slug) slugs.add(turn.pricing.slug);
  for (const { row } of localEntries) {
    for (const usage of row.models) {
      const slug = localModelSlug(usage.model);
      if (slug) slugs.add(slug);
    }
  }
  const modelConditions: SQL[] = [];
  if (modelIds.size) modelConditions.push(inArray(models.id, [...modelIds]));
  if (slugs.size) modelConditions.push(inArray(models.slug, [...slugs]));
  const modelRows = modelConditions.length
    ? await db
        .select({ id: models.id, slug: models.slug, name: models.name })
        .from(models)
        .where(or(...modelConditions))
    : [];
  const modelsBySlug = new Map(modelRows.map((model) => [model.slug, model]));
  const modelNames = new Map(modelRows.map((model) => [model.id, model.name]));
  const slugModel = (slug: string) => modelsBySlug.get(slug)?.id ?? `slug:${slug}`;

  const entries: Entry[] = [];
  const keyTotals = new Breakdown();

  for (const completion of completions) {
    let project = completion.chatId ? (completion.projectId ?? NO_PROJECT) : OUTSIDE_CHATROOM;
    let harness = completion.chatId ? "radium" : "api";
    // An agent's Gateway calls join that agent's session: its harness row and Project.
    if (!completion.chatId && completion.clientSession) {
      const session = resolveSession(completion.clientSession);
      // The session's chat is another member's private chat: its calls are hidden like its turns,
      // not shown as plain API traffic.
      if (session === null) continue;
      const source = localSources.get(completion.clientSession);
      const agentHarness =
        session && (session.agentId || source) ? harnessOf(session, source) : undefined;
      if (session && agentHarness) {
        harness = agentHarness;
        project = session.project;
      }
    }
    if (input.project && project !== input.project) continue;

    const entry: Entry = {
      time: completion.createdAt.getTime(),
      source: "gateway",
      harness,
      project,
      model: completion.modelId,
      cost: completion.cost ?? undefined,
      pending: false,
      promptTokens: completion.promptTokens,
      completionTokens: completion.completionTokens,
      reasoningTokens: completion.reasoningTokens ?? 0,
      cachedTokens: completion.cachedTokens ?? 0,
      writtenCacheTokens: completion.writtenCacheTokens ?? 0,
    };
    entries.push(entry);
    keyTotals.add(completion.apiKeyId ?? UNATTRIBUTED_KEY, entry);
  }

  for (const turn of turns) {
    const project = turn.projectId ?? NO_PROJECT;
    if (input.project && project !== input.project) continue;

    let model = `agent:${turn.agentId}:${turn.model ? modelKey(turn.model.id) : "unknown"}`;
    if (turn.pricing.slug) model = slugModel(turn.pricing.slug);
    if (!modelNames.has(model)) {
      modelNames.set(
        model,
        turn.pricing.modelName ?? (turn.model ? agentModelName(turn.model) : "Unknown model"),
      );
    }

    const tokens = turn.tokens ? normalizeAcpUsage(turn.tokens) : undefined;
    entries.push({
      time: turn.endedAt.getTime(),
      source: "agent",
      harness: `acp:${turn.agentId}`,
      project,
      model,
      cost: turn.cost ?? undefined,
      pending: turn.pricingStatus === "pending",
      promptTokens: tokens?.prompt_tokens ?? 0,
      completionTokens: tokens?.completion_tokens ?? 0,
      reasoningTokens: tokens?.completion_tokens_details?.reasoning_tokens ?? 0,
      cachedTokens: tokens?.prompt_tokens_details?.cached_tokens ?? 0,
      writtenCacheTokens: tokens?.prompt_tokens_details?.written_cache_tokens ?? 0,
    });
  }

  for (const { row, session } of localEntries) {
    if (input.project && session.project !== input.project) continue;
    const harness = harnessOf(session, row.agent)!;
    // ccusage's total also counts reasoning tokens its per-model rows leave out.
    const modelTokens = row.models.reduce(
      (sum, model) =>
        sum +
        model.inputTokens +
        model.outputTokens +
        model.cacheReadTokens +
        model.cacheCreationTokens,
      0,
    );
    const reasoning = Math.max(0, row.totalTokens - modelTokens);
    const rowModels = row.models.length
      ? row.models
      : [
          {
            model: "",
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            cost: undefined,
            estimatedCost: undefined,
          },
        ];

    for (const [index, usage] of rowModels.entries()) {
      const slug = localModelSlug(usage.model);
      let model = `local:${usage.model ? modelKey(usage.model) : "unknown"}`;
      if (slug) model = slugModel(slug);
      if (!modelNames.has(model)) modelNames.set(model, usage.model || "Unknown model");

      const extra = index === 0 ? reasoning : 0;
      const cost = usage.cost ?? usage.estimatedCost;
      entries.push({
        time: Date.parse(`${row.day}T00:00:00Z`),
        source: "local",
        session: `${row.workerId}\0${row.agent}\0${row.sessionId}`,
        harness,
        project: session.project,
        model,
        cost,
        // Still waiting for a models.dev lookup: shown as pricing, not unknown.
        pending: cost === undefined && !!row.priceKey,
        promptTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens,
        completionTokens: usage.outputTokens + extra,
        reasoningTokens: extra,
        cachedTokens: usage.cacheReadTokens,
        writtenCacheTokens: usage.cacheCreationTokens,
      });
    }
  }

  const summary = {
    spend: 0,
    gatewayCost: 0,
    agentCost: 0,
    unknownCostRequests: 0,
    unknownCostTurns: 0,
    pendingTurns: 0,
    requests: 0,
    agentTurns: 0,
    localSessions: 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    writtenCacheTokens: 0,
  };
  const localSessionKeys = new Set<string>();
  const daily = new Map<string, Activity["daily"][number]>();
  const byModel = new Breakdown();
  const byHarness = new Breakdown();
  const byProject = new Breakdown();

  for (const entry of entries) {
    const cost = entry.cost ?? 0;
    summary.spend += cost;
    if (entry.source === "gateway") summary.gatewayCost += cost;
    else summary.agentCost += cost;

    if (entry.source === "gateway") {
      summary.requests += 1;
      if (entry.cost === undefined) summary.unknownCostRequests += 1;
    } else {
      if (entry.source === "agent") summary.agentTurns += 1;
      else if (entry.session) localSessionKeys.add(entry.session);
      if (entry.pending) summary.pendingTurns += 1;
      else if (entry.cost === undefined) summary.unknownCostTurns += 1;
    }
    summary.promptTokens += entry.promptTokens;
    summary.completionTokens += entry.completionTokens;
    summary.reasoningTokens += entry.reasoningTokens;
    summary.cachedTokens += entry.cachedTokens;
    summary.writtenCacheTokens += entry.writtenCacheTokens;

    const date = utcDay(entry.time);
    const day = daily.get(date) ?? {
      date,
      cost: 0,
      gatewayCost: 0,
      agentCost: 0,
      requests: 0,
      turns: 0,
      models: {},
    };
    day.cost += cost;
    if (entry.source === "gateway") {
      day.gatewayCost += cost;
      day.requests += 1;
    } else {
      day.agentCost += cost;
      if (entry.source === "agent") day.turns += 1;
    }
    day.models[entry.model] = (day.models[entry.model] ?? 0) + 1;
    daily.set(date, day);

    byModel.add(entry.model, entry);
    byHarness.add(entry.harness, entry);
    byProject.add(entry.project, entry);
  }
  summary.localSessions = localSessionKeys.size;

  const topModels = byModel
    .entries()
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .slice(0, 10);
  const topKeys = keyTotals
    .entries()
    .sort((a, b) => b[1].requests - a[1].requests)
    .slice(0, 5);

  const keyIds = topKeys.map(([id]) => id).filter((id) => id !== UNATTRIBUTED_KEY);
  const projectIds = byProject
    .entries()
    .map(([id]) => id)
    .filter((id) => id !== NO_PROJECT && id !== OUTSIDE_CHATROOM);
  const [keyRows, projectRows] = await Promise.all([
    keyIds.length
      ? db
          .select({ id: apiKeys.id, name: apiKeys.name })
          .from(apiKeys)
          .where(and(eq(apiKeys.workspaceId, workspaceId), inArray(apiKeys.id, keyIds)))
      : [],
    projectIds.length
      ? db
          .select({ id: projects.id, color: projects.color })
          .from(projects)
          .where(and(eq(projects.workspaceId, workspaceId), inArray(projects.id, projectIds)))
      : [],
  ]);
  const keyNames = new Map(keyRows.map((key) => [key.id, key.name]));
  const projectColors = new Map(projectRows.map((project) => [project.id, project.color]));
  const agentNames = new Map(
    definitions.map((definition) => [definition.agentId, definition.name]),
  );

  const harnesses: Activity["harnesses"] = byHarness.entries().map(([id, totals]) => {
    if (id.startsWith("acp:")) {
      const agentId = id.slice("acp:".length);
      return { id, kind: "agent", agentId, name: agentNames.get(agentId) ?? agentId, ...totals };
    }
    // A CLI no ACP agent definition matches.
    if (id.startsWith("local:")) {
      return { id, kind: "agent", name: localAgentName(id.slice("local:".length)), ...totals };
    }
    return id === "radium"
      ? { id, kind: "radium", name: "Radium agent", ...totals }
      : { id, kind: "api", name: "Gateway API", ...totals };
  });

  return {
    summary,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    models: topModels
      .map(([id, totals]) => ({ id, name: modelNames.get(id) ?? "Unknown model", ...totals }))
      .sort((a, b) => b.tokens - a.tokens),
    harnesses: harnesses.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens),
    projects: byProject
      .entries()
      .map(([id, totals]) => {
        const color = projectColors.get(id);
        return { id, ...(color ? { color } : {}), ...totals };
      })
      .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens),
    apiKeys: topKeys
      .map(([id, totals]) => ({
        id,
        name: id === UNATTRIBUTED_KEY ? "Radium Chatroom" : (keyNames.get(id) ?? "Deleted key"),
        requests: totals.requests,
        cost: totals.cost,
      }))
      .sort((a, b) => b.requests - a.requests),
    truncated,
  };
}

/**
 * Resolves agent sessions in bulk, then answers synchronously: the Radium chat bound to a session
 * (`null` when that chat is private to someone else), else an indexed agent session whose folder
 * is a Project folder. Local rows know their Worker; Gateway calls carry only the session id.
 * A session no table knows resolves to an unfiled one.
 */
async function sessionResolver(
  db: Database,
  workspace: { id: string; ownerId: string },
  sessionIds: string[],
) {
  type Chat = { project: string; visible: boolean };
  const bound = new Map<
    string,
    Array<{ workerId: string; agentId: string; chatId: string } & Chat>
  >();
  const indexed = new Map<
    string,
    Array<{ workerId: string; agentId: string; cwd: string; chatId: string | null } & Chat>
  >();
  const folders = new Map<string, string>();

  if (sessionIds.length) {
    const visible = sql<boolean>`coalesce(${visibleIn(workspace.id, workspace.ownerId)}, false)`;
    const [boundRows, indexedRows, folderRows] = await Promise.all([
      db
        .select({
          chatId: acpSessions.chatId,
          workerId: acpSessions.workerId,
          agentId: acpSessions.agentId,
          sessionId: acpSessions.sessionId,
          projectId: chats.projectId,
          visible,
        })
        .from(acpSessions)
        .innerJoin(chats, eq(chats.id, acpSessions.chatId))
        .where(
          and(
            eq(acpSessions.workspaceId, workspace.id),
            inArray(acpSessions.sessionId, sessionIds),
          ),
        )
        .orderBy(asc(acpSessions.createdAt)),
      db
        .select({
          chatId: acpAgentSessions.chatId,
          workerId: acpAgentSessions.workerId,
          agentId: acpAgentSessions.agentId,
          sessionId: acpAgentSessions.sessionId,
          cwd: acpAgentSessions.cwd,
          projectId: chats.projectId,
          visible,
        })
        .from(acpAgentSessions)
        .leftJoin(chats, eq(chats.id, acpAgentSessions.chatId))
        .where(
          and(
            eq(acpAgentSessions.workspaceId, workspace.id),
            inArray(acpAgentSessions.sessionId, sessionIds),
          ),
        ),
      // The earliest Project wins when several share a folder.
      db
        .select({
          projectId: projectFolders.projectId,
          workerId: projectFolders.workerId,
          directory: projectFolders.directory,
        })
        .from(projectFolders)
        .innerJoin(projects, eq(projects.id, projectFolders.projectId))
        .where(eq(projects.workspaceId, workspace.id))
        .orderBy(asc(projects.createdAt), asc(projects.id)),
    ]);
    for (const row of boundRows) {
      if (!row.sessionId) continue;
      const list = bound.get(row.sessionId) ?? [];
      list.push({
        workerId: row.workerId,
        agentId: row.agentId,
        chatId: row.chatId,
        project: row.projectId ?? NO_PROJECT,
        visible: row.visible,
      });
      bound.set(row.sessionId, list);
    }
    for (const row of indexedRows) {
      const list = indexed.get(row.sessionId) ?? [];
      list.push({
        workerId: row.workerId,
        agentId: row.agentId,
        cwd: row.cwd,
        chatId: row.chatId,
        project: row.projectId ?? NO_PROJECT,
        visible: row.visible === true,
      });
      indexed.set(row.sessionId, list);
    }
    for (const folder of folderRows) {
      const key = `${folder.workerId}\0${bareDirectory(folder.directory)}`;
      if (!folders.has(key)) folders.set(key, folder.projectId);
    }
  }

  const resolved = new Map<string, AgentSession | null>();
  return (sessionId: string, workerId?: string): AgentSession | null => {
    const key = `${workerId ?? ""}\0${sessionId}`;
    const cached = resolved.get(key);
    if (cached !== undefined) return cached;

    const matches = <T extends { workerId: string }>(row: T) =>
      workerId === undefined || row.workerId === workerId;
    const chatSession = bound.get(sessionId)?.find(matches);
    const indexSession = chatSession ? undefined : indexed.get(sessionId)?.find(matches);
    let session: AgentSession | null;
    if (chatSession) {
      session = chatSession.visible
        ? { chatId: chatSession.chatId, agentId: chatSession.agentId, project: chatSession.project }
        : null;
    } else if (indexSession?.chatId) {
      session = indexSession.visible
        ? {
            chatId: indexSession.chatId,
            agentId: indexSession.agentId,
            project: indexSession.project,
          }
        : null;
    } else {
      session = {
        ...(indexSession ? { agentId: indexSession.agentId } : {}),
        project:
          (indexSession &&
            folders.get(`${indexSession.workerId}\0${bareDirectory(indexSession.cwd)}`)) ||
          NO_PROJECT,
      };
    }
    resolved.set(key, session);
    return session;
  };
}
