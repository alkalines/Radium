import type { InferenceMode, ProviderPricing } from "contracts/gateway/provider";
import { LOCAL_AI_LOADED_FRESH_MS, localAiLoadedKey } from "contracts/local-ai/contract";
import {
  DEFAULT_ROUTING_SETTINGS,
  type CooldownReason,
  type ProviderRouting,
  type RoutingSettings,
} from "contracts/routing/settings";
import { eq, sql } from "drizzle-orm";

import { workspaces, workspaceSettings } from "platform/db/schema/workspaces";
import { invalidate } from "platform/live/invalidations";
import { defineScript, type Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import {
  GatewayRequestError,
  assertModelKind,
  resolveRoutableProviders,
  routableCandidateId,
  type RoutableCredential,
  type RoutableProvider,
} from "../routable";
import { nextCooldown, type FailureDecision } from "./failures";
import {
  applyRoutingPreferences,
  type ProviderMetrics,
  type RoutingPreferences,
} from "./preferences";
import {
  highestPriorityTier,
  loadedSubset,
  pickFromTier,
  providersForServiceTier,
  roundRobinSuccessor,
  selectionCandidateId,
  smoothWeightedStep,
  type SelectionCandidate,
  type SmoothCredit,
  type WeightedState,
} from "./selection";
import type { RoutingSession } from "./session";
import type { CompletionKind } from "../usage";

/*
 * Routing state lives in Valkey, never in Postgres (port of Convex `routing_cursors`,
 * `routing_sessions`, `routing_cooldowns`). Every key of a workspace shares the `{workspace}` hash
 * tag, so one script can touch them on a cluster:
 *
 * - `routing:{ws}:cursor:<model>`: round-robin / smooth weighted cursor of providers and of each
 *   provider's credentials (JSON, 7 day sliding TTL; losing it only restarts a rotation).
 * - `routing:{ws}:session:<session>::<model>:<tier>`: session-affinity binding (JSON
 *   `{provider, credential}`), TTL = `sessionAffinityTtlSeconds`, refreshed on every reuse.
 * - `routing:{ws}:cooldown:<candidate>/<credential>/<model>`: one cooldown record (JSON). An
 *   empty model is the credential-wide scope. Kept until a day after `nextRetryAt` (TTL
 *   instead of the Convex prune cron) so quota backoff keeps escalating across nearby
 *   windows. The candidate is the provider slug, or `slug~offerKey` for one Radium Local AI
 *   engine offer, so a dead engine cools only its own offer, never its siblings.
 * - `routing:{ws}:cooldowns`: sorted set of cooldown ids scored by their key's expiry, the index
 *   the owner's configuration view lists.
 * - `routing:<ws>:local-loaded:<provider>/<model>` (contracts `localAiLoadedKey`, no hash tag):
 *   advisory JSON `{loadedAt}` marker a Worker report writes while its model is resident. Read
 *   in a separate best-effort batch on new picks only — never an optimistic check — so a stale
 *   or flipped marker cannot churn an affinity binding or force a recompute.
 *
 * Pick and report are optimistic transactions, as the Convex mutations were under OCC: one `MGET`
 * reads the state, the decision is computed here (the same tested policy functions), and one Lua
 * script applies the writes only if every key read for the decision is unchanged, else the decision
 * is recomputed. A pick that only reads (fill-first without affinity, the common case) is one
 * round trip.
 */

/** Credential-wide cooldowns use this model scope. */
export const ALL_MODELS = "";
/** Cooldown reasons that mean the credential cannot serve until the owner or upstream acts. */
const HARD_BLOCK_REASONS: Record<CooldownReason, boolean> = {
  quota: true,
  unauthorized: true,
  payment_required: true,
  not_found: true,
  model_unsupported: true,
  transient: false,
  other: false,
};
const CURSOR_TTL_MS = 7 * 24 * 60 * 60_000;
const COOLDOWN_RETENTION_MS = 24 * 60 * 60_000;
/** Recent completions sampled for `sort: throughput | latency`. */
const METRIC_SAMPLE_SIZE = 200;
/** Listed cooldowns per workspace, as Convex. */
const MAX_LISTED_COOLDOWNS = 500;
/**
 * Optimistic retries before a decision is used without persisting its cursor or binding. Cursors
 * and bindings are advisory, so heavy contention degrades rotation fairness, never availability.
 */
const MAX_WRITE_ATTEMPTS = 8;

/** A routable provider narrowed to a request's service tier / inference mode, with its quote. */
export type RoutingCandidate = RoutableProvider & {
  /** Pricing frozen for the requested tier or mode; `undefined` when unknown. */
  quote?: ProviderPricing;
  inferenceMode?: InferenceMode;
};

/** The provider credential chosen for one attempt. */
export type RoutableTarget = Omit<RoutingCandidate, "credentials"> & {
  credential: RoutableCredential;
};

/**
 * Everything a request's attempts route over, resolved once per request: settings, the workspace
 * owner (invalidations), and the providers that survived tier, mode and request preferences, in
 * preference order.
 */
export type RoutingPlan = {
  workspaceId: string;
  ownerId: string;
  model: string;
  /** Canonical requested tier (`fast` → `priority`); `undefined` for `auto` / absent. */
  tier?: string;
  settings: RoutingSettings;
  providers: RoutingCandidate[];
  preferred: SelectionCandidate[];
};

/** Result of one routing decision. */
export type RoutingPick =
  | { ok: true; target: RoutableTarget }
  | {
      ok: false;
      /** Milliseconds until the soonest cooldown ends; 0 when only already-tried credentials remain. */
      retryAfterMs: number;
      message: string;
    };

/** One stored cooldown, as the owner's configuration view lists it. */
export type CooldownRecord = {
  /** `<provider>/<credential>/<model>`. */
  id: string;
  provider: string;
  credential: string;
  /** Empty for a credential-wide cooldown. */
  model: string;
  reason: CooldownReason;
  nextRetryAt: number;
  backoffLevel: number;
  status?: number;
  message?: string;
  /** When the failure was recorded; successes dispatched before it cannot clear it. */
  recordedAt: number;
};

type StoredCooldown = Omit<CooldownRecord, "id"> & {
  /** Candidate id when it differs from the provider slug (Radium Local AI engine offers). */
  candidate?: string;
};
type Binding = {
  provider: string;
  credential: string;
  /** Candidate id when it differs from the provider slug; absent reads as the slug. */
  candidate?: string;
};
type Cursor = {
  lastProvider?: string;
  weighted: WeightedState;
  /** Per-provider credential rotation. */
  credentials: Record<string, { last?: string; credits: SmoothCredit[] }>;
};
type ActiveBlock = { until: number; reason: CooldownReason };
/** A key read for a decision and its value then (`null`: absent). */
type Check = [key: string, value: string | null];
/** A write: `null` deletes. */
type Write = [key: string, value: string | null, ttlMs: number];
type IndexChange = { add?: Array<[member: string, expiresAt: number]>; remove?: string[] };

const routingPrefix = (workspaceId: string) => `routing:{${workspaceId}}:`;
const cursorKey = (workspaceId: string, model: string) =>
  `${routingPrefix(workspaceId)}cursor:${model}`;
const cooldownIndexKey = (workspaceId: string) => `${routingPrefix(workspaceId)}cooldowns`;
const cooldownKey = (workspaceId: string, id: string) =>
  `${routingPrefix(workspaceId)}cooldown:${id}`;
const cooldownId = (candidate: string, credential: string, model: string) =>
  `${candidate}/${credential}/${model}`;
/** Identity of one candidate credential within a request (`candidate/credential`). */
export const targetKey = (candidate: string, credential: string) => `${candidate}/${credential}`;

/** `fast` is the Responses API alias of `priority`; `auto` means no requested tier. */
export function canonicalServiceTier(tier: string | null | undefined): string | undefined {
  if (!tier || tier === "auto") return undefined;
  return tier === "fast" ? "priority" : tier;
}

function sessionKey(workspaceId: string, session: string, model: string, tier: string | undefined) {
  return `${routingPrefix(workspaceId)}session:${session}::${model}:${tier ?? "auto"}`;
}

/**
 * Applies writes only if every checked key still holds the value the decision read. ARGV[1] is
 * JSON `{ c: [[keyIndex, value|false]], w: [[keyIndex, value|false, ttlMs]], i: indexKeyIndex,
 * a: [[member, expiresAt]], r: [member], now }`; numbers travel as strings (Lua would format large
 * ones in exponent notation). The cooldown index is trimmed of expired members and expires with
 * its last member. Returns 1 when applied, 0 on a conflict.
 */
const applyIfUnchanged = defineScript(`
  local op = cjson.decode(ARGV[1])
  for _, check in ipairs(op.c) do
    if redis.call("GET", KEYS[check[1]]) ~= check[2] then return 0 end
  end
  for _, write in ipairs(op.w) do
    if write[2] == false then
      redis.call("DEL", KEYS[write[1]])
    else
      redis.call("SET", KEYS[write[1]], write[2], "PX", write[3])
    end
  end
  if op.i then
    local index = KEYS[op.i]
    for _, entry in ipairs(op.a) do redis.call("ZADD", index, entry[2], entry[1]) end
    for _, member in ipairs(op.r) do redis.call("ZREM", index, member) end
    redis.call("ZREMRANGEBYSCORE", index, "-inf", op.now)
    local last = redis.call("ZRANGE", index, -1, -1, "WITHSCORES")
    if last[2] then redis.call("PEXPIREAT", index, last[2]) end
  end
  return 1
`);

async function readKeys(kv: Kv, keys: string[]): Promise<Array<string | null>> {
  if (keys.length === 0) return [];
  return (await kv.command("MGET", keys)) as Array<string | null>;
}

/**
 * Whether one local-loaded marker value is fresh at `now`. The marker is advisory JSON
 * `{loadedAt}` written from a Worker report; absent, unparsable, or non-numeric values are
 * cold. A `loadedAt` slightly in the future (clock skew) still satisfies the window.
 */
function isFreshLoadedMarker(value: string | null | undefined, now: number): boolean {
  if (!value) return false;
  try {
    const marker: unknown = JSON.parse(value);
    if (!marker || typeof marker !== "object" || !("loadedAt" in marker)) return false;
    const loadedAt: unknown = marker.loadedAt;
    return (
      typeof loadedAt === "number" &&
      Number.isFinite(loadedAt) &&
      now - loadedAt <= LOCAL_AI_LOADED_FRESH_MS
    );
  } catch {
    return false;
  }
}

/**
 * Candidates among `candidates` reporting the model loaded, per their fresh local-loaded
 * markers (offer-scoped for Radium Local AI engine offers). Best-effort and advisory: a
 * failed batch read leaves every candidate cold, so the existing strategy decides; callers
 * must not put these keys in optimistic checks.
 */
async function freshLoadedProviders(
  kv: Kv,
  workspaceId: string,
  model: string,
  candidates: readonly SelectionCandidate[],
  now: number,
): Promise<ReadonlySet<string>> {
  const loaded = new Set<string>();
  if (candidates.length === 0) return loaded;
  let values: Array<string | null>;
  try {
    values = await readKeys(
      kv,
      candidates.map((candidate) =>
        localAiLoadedKey(workspaceId, candidate.provider, model, candidate.offerKey),
      ),
    );
  } catch {
    return loaded;
  }
  for (const [index, candidate] of candidates.entries()) {
    if (isFreshLoadedMarker(values[index], now)) loaded.add(selectionCandidateId(candidate));
  }
  return loaded;
}

async function applyWrites(
  kv: Kv,
  workspaceId: string,
  checks: Check[],
  writes: Write[],
  index: IndexChange | undefined,
  now: number,
): Promise<boolean> {
  const keys: string[] = [];
  const slot = (key: string) => {
    const found = keys.indexOf(key);
    if (found >= 0) return found + 1;
    keys.push(key);
    return keys.length;
  };
  const op = {
    c: checks.map(([key, value]) => [slot(key), value ?? false]),
    w: writes.map(([key, value, ttlMs]) => [
      slot(key),
      value ?? false,
      String(Math.max(1, Math.ceil(ttlMs))),
    ]),
    i: index ? slot(cooldownIndexKey(workspaceId)) : undefined,
    a: (index?.add ?? []).map(([member, expiresAt]) => [member, String(Math.ceil(expiresAt))]),
    r: index?.remove ?? [],
    now: String(now),
  };
  return Number(await kv.eval(applyIfUnchanged, keys, [JSON.stringify(op)])) === 1;
}

/**
 * Effective routing settings and owner of a workspace, for Gateway-key and internal requests that
 * did not load the workspace through a procedure.
 */
export async function readRoutingContext(
  db: Database,
  workspaceId: string,
): Promise<{ ownerId: string; settings: RoutingSettings }> {
  const [row] = await db
    .select({ ownerId: workspaces.ownerId, routing: workspaceSettings.routing })
    .from(workspaces)
    .leftJoin(workspaceSettings, eq(workspaceSettings.workspaceId, workspaces.id))
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!row) throw new GatewayRequestError("Workspace not found.", 404);
  return { ownerId: row.ownerId, settings: row.routing ?? DEFAULT_ROUTING_SETTINGS };
}

/**
 * Resolve the providers a request may route to, once per request: routable providers of the
 * model, narrowed to those supporting the requested service tier and inference mode, then
 * filtered and re-ranked by the request's provider preferences. Configuration errors (unknown
 * model, nothing configured, no provider for the tier or mode, preferences matching nothing)
 * throw {@link GatewayRequestError}.
 */
export async function planRouting(
  db: Database,
  request: {
    workspaceId: string;
    model: string;
    /** Catalogue operation kind the model must serve; gates before providers resolve. */
    kind?: CompletionKind;
    serviceTier?: string;
    inferenceMode?: string;
    preferences: RoutingPreferences;
  },
): Promise<RoutingPlan> {
  // The kind gate runs first so a type mismatch is reported as itself, never masked by (or
  // racing) whatever provider resolution would have failed with.
  if (request.kind) await assertModelKind(db, request.model, request.kind);
  const [{ ownerId, settings }, routable] = await Promise.all([
    readRoutingContext(db, request.workspaceId),
    resolveRoutableProviders(db, request.workspaceId, request.model),
  ]);
  const tier = canonicalServiceTier(request.serviceTier);
  const providers = providersForServiceTier(routable, tier, request.inferenceMode).filter(
    (provider) =>
      (!provider.inferenceMode?.provider_body.reasoning ||
        provider.npm === "@ai-sdk/openai" ||
        provider.npm === "@opencoredev/loginwithchatgpt-ai") &&
      (!provider.inferenceMode?.provider_body.speed || provider.npm === "@ai-sdk/anthropic") &&
      (!provider.inferenceMode?.provider_headers || provider.npm === "@ai-sdk/anthropic"),
  );
  if ((tier || request.inferenceMode) && providers.length === 0) {
    throw new GatewayRequestError(
      `No provider supports the requested inference mode or service tier for ${request.model}.`,
    );
  }

  const metrics = request.preferences.sort
    ? await providerMetrics(db, request, providers, request.preferences.sort, tier)
    : new Map();
  const preferred = applyRoutingPreferences(
    providers.map((provider) => ({
      provider: provider.slug,
      id: routableCandidateId(provider),
      ...(provider.offerKey ? { offerKey: provider.offerKey } : {}),
      priority: provider.routing.priority,
      weight: provider.routing.weight,
      supportedParameters: provider.model.supported_parameters,
      ...(provider.quote ? { pricing: provider.quote } : {}),
    })),
    request.preferences,
    metrics,
  );
  if (preferred.length === 0) {
    throw new GatewayRequestError(
      request.preferences.only?.length === 1
        ? `Model ${request.model} is not available on provider ${request.preferences.only[0]}.`
        : `No configured provider for model ${request.model} matches the request provider preferences.`,
    );
  }

  const byCandidateId = new Map(
    providers.map((provider) => [routableCandidateId(provider), provider]),
  );
  return {
    workspaceId: request.workspaceId,
    ownerId,
    model: request.model,
    tier,
    settings,
    providers: preferred.map((candidate) => byCandidateId.get(selectionCandidateId(candidate))!),
    preferred,
  };
}

/**
 * Price from each provider's frozen quote (input + output per token); throughput (tokens/s) and
 * latency (TTFT ms) averaged over the workspace's last {@link METRIC_SAMPLE_SIZE} completions of
 * this model, tier and mode, in one aggregate.
 */
async function providerMetrics(
  db: Database,
  request: { workspaceId: string; model: string; inferenceMode?: string },
  providers: RoutingCandidate[],
  sort: NonNullable<RoutingPreferences["sort"]>,
  tier: string | undefined,
): Promise<ProviderMetrics> {
  const metrics: ProviderMetrics = new Map();
  if (sort === "price") {
    for (const provider of providers) {
      if (!provider.quote?.input.trim() || !provider.quote.output.trim()) continue;
      const input = Number(provider.quote.input);
      const output = Number(provider.quote.output);
      if (Number.isFinite(input) && input >= 0 && Number.isFinite(output) && output >= 0) {
        metrics.set(provider.slug, { price: input + output });
      }
    }
    return metrics;
  }

  const rows = await db.execute<{
    provider: string;
    throughput: number | null;
    latency: number | null;
  }>(sql`
    select recent.provider,
      avg(recent.completion_tokens / (recent.gen_time_ms / 1000)) filter (where recent.gen_time_ms > 0) as throughput,
      avg(recent.ttft_ms) filter (where recent.ttft_ms > 0) as latency
    from (
      select provider, model_id, canceled, requested_service_tier, inference_mode,
        completion_tokens, gen_time_ms, ttft_ms
      from chat_completions
      where workspace_id = ${request.workspaceId}
      order by created_at desc
      limit ${METRIC_SAMPLE_SIZE}
    ) recent
    join models on models.id = recent.model_id and models.slug = ${request.model}
    where not recent.canceled
      and coalesce(recent.requested_service_tier, 'auto') = ${tier ?? "auto"}
      and recent.inference_mode is not distinct from ${request.inferenceMode ?? null}::text
    group by recent.provider
  `);
  for (const row of rows) {
    metrics.set(row.provider, {
      throughput: row.throughput === null ? undefined : Number(row.throughput),
      latency: row.latency === null ? undefined : Number(row.latency),
    });
  }
  return metrics;
}

/**
 * Choose the provider credential for the next attempt and persist strategy and session-affinity
 * state atomically, so concurrent requests never reuse a stale cursor. The strategy first picks a
 * provider among those with a usable credential, then rotates among that provider's usable
 * credentials. `excluded` holds {@link targetKey}s already attempted in the current retry round.
 */
export async function pickTarget(
  kv: Kv,
  plan: RoutingPlan,
  request: { session?: RoutingSession; excluded: ReadonlySet<string> },
): Promise<RoutingPick> {
  for (let attempt = 1; ; attempt++) {
    const now = Date.now();
    const decision = await decidePick(kv, plan, request, now);
    if (decision.writes.length === 0) return decision.pick;
    if (await applyWrites(kv, plan.workspaceId, decision.checks, decision.writes, undefined, now)) {
      return decision.pick;
    }
    if (attempt >= MAX_WRITE_ATTEMPTS) {
      console.warn("[gateway] routing cursor contention; pick not persisted", {
        workspace: plan.workspaceId,
        model: plan.model,
      });
      return decision.pick;
    }
  }
}

async function decidePick(
  kv: Kv,
  plan: RoutingPlan,
  request: { session?: RoutingSession; excluded: ReadonlySet<string> },
  now: number,
): Promise<{ pick: RoutingPick; checks: Check[]; writes: Write[] }> {
  const { settings, workspaceId, model, tier } = plan;
  const session = settings.sessionAffinity ? request.session : undefined;
  const primaryKey = session && sessionKey(workspaceId, session.primary, model, tier);
  const fallbackKey = session?.fallback && sessionKey(workspaceId, session.fallback, model, tier);

  const cooldownKeys: string[] = [];
  for (const provider of plan.providers) {
    for (const credential of provider.credentials) {
      for (const scope of [ALL_MODELS, model]) {
        cooldownKeys.push(
          cooldownKey(workspaceId, cooldownId(routableCandidateId(provider), credential.id, scope)),
        );
      }
    }
  }
  const stateKeys = [cursorKey(workspaceId, model), primaryKey ?? "", fallbackKey ?? ""].filter(
    Boolean,
  );
  const values = await readKeys(kv, [...stateKeys, ...cooldownKeys]);
  const raw = new Map(stateKeys.map((key, index) => [key, values[index] ?? null]));

  const blocks = new Map<string, ActiveBlock>();
  let index = stateKeys.length;
  for (const provider of plan.providers) {
    for (const credential of provider.credentials) {
      for (let scope = 0; scope < 2; scope++) {
        const value = values[index++];
        if (!value) continue;
        const record = JSON.parse(value) as StoredCooldown;
        if (record.nextRetryAt <= now) continue;
        const key = targetKey(routableCandidateId(provider), credential.id);
        const current = blocks.get(key);
        if (!current || record.nextRetryAt > current.until) {
          blocks.set(key, { until: record.nextRetryAt, reason: record.reason });
        }
      }
    }
  }

  const checks: Check[] = [];
  const writes: Write[] = [];
  const cursorRaw = raw.get(cursorKey(workspaceId, model)) ?? null;
  const cursor: Cursor = cursorRaw
    ? (JSON.parse(cursorRaw) as Cursor)
    : { weighted: [], credentials: {} };
  let cursorChanged = false;

  // A candidate is selectable while any of its credentials is neither cooling nor tried
  // (nor, under weighted round-robin, weighted 0).
  const usable = new Map<string, RoutableCredential[]>();
  for (const provider of plan.providers) {
    const candidateId = routableCandidateId(provider);
    usable.set(
      candidateId,
      provider.credentials.filter((credential) => {
        const key = targetKey(candidateId, credential.id);
        if (blocks.has(key) || request.excluded.has(key)) return false;
        return settings.strategy !== "weighted-round-robin" || credential.weight > 0;
      }),
    );
  }
  let available = plan.preferred.filter(
    (candidate) => usable.get(selectionCandidateId(candidate))!.length > 0,
  );
  if (settings.strategy === "weighted-round-robin") {
    available = available.filter((candidate) => candidate.weight > 0);
  }

  const finish = (pick: RoutingPick) => {
    if (cursorChanged) {
      checks.push([cursorKey(workspaceId, model), cursorRaw]);
      writes.push([cursorKey(workspaceId, model), JSON.stringify(cursor), CURSOR_TTL_MS]);
    }
    return { pick, checks, writes };
  };

  if (available.length === 0) {
    return finish({
      ok: false,
      ...unavailableDetails(plan.providers, blocks, request.excluded, now),
    });
  }

  const providerByCandidateId = new Map(
    plan.providers.map((provider) => [routableCandidateId(provider), provider]),
  );
  const target = (candidateId: string, credential: RoutableCredential): RoutingPick => {
    const { credentials: _credentials, ...provider } = providerByCandidateId.get(candidateId)!;
    return { ok: true, target: { ...provider, credential } };
  };
  const pickCredentialOf = (candidateId: string): RoutingPick => {
    const credentials = usable.get(candidateId)!;
    const top = Math.max(...credentials.map((credential) => credential.priority));
    const tierCredentials = credentials.filter((credential) => credential.priority === top);
    if (settings.strategy === "fill-first" || tierCredentials.length === 1) {
      return target(candidateId, tierCredentials[0]!);
    }
    const state = cursor.credentials[candidateId] ?? { credits: [] };
    let picked: RoutableCredential;
    if (settings.strategy === "weighted-round-robin") {
      const result = smoothWeightedStep(
        tierCredentials,
        (credential) => credential.id,
        state.credits,
      );
      picked = result.picked;
      cursor.credentials[candidateId] = { ...state, credits: result.credits };
    } else {
      const ordered = [...tierCredentials].sort((left, right) => (left.id < right.id ? -1 : 1));
      picked = roundRobinSuccessor(ordered, (credential) => credential.id, state.last)!;
      cursor.credentials[candidateId] = { ...state, last: picked.id };
    }
    cursorChanged = true;
    return target(candidateId, picked);
  };
  const pickNew = async (): Promise<RoutingPick> => {
    const top = highestPriorityTier(available);
    // Residency preference inside the tier only, on new picks: pins and orders have already
    // collapsed the tier (often to one provider), affinity reuse never reaches this path, and
    // loadedSubset is neutral when no marker is fresh. The marker read stays out of `checks`.
    const subset = loadedSubset(top, await freshLoadedProviders(kv, workspaceId, model, top, now));
    if (settings.strategy === "fill-first")
      return pickCredentialOf(selectionCandidateId(subset[0]!));
    const result = pickFromTier(settings.strategy, subset, {
      lastProvider: cursor.lastProvider,
      weighted: cursor.weighted,
    })!;
    cursor.lastProvider = result.cursor.lastProvider;
    cursor.weighted = result.cursor.weighted;
    cursorChanged = true;
    return pickCredentialOf(selectionCandidateId(result.picked));
  };

  if (!session || !primaryKey) return finish(await pickNew());

  const ttlMs = settings.sessionAffinityTtlSeconds * 1000;
  const bind = (key: string, pick: Extract<RoutingPick, { ok: true }>) => {
    checks.push([key, raw.get(key) ?? null]);
    const candidateId = routableCandidateId(pick.target);
    writes.push([
      key,
      JSON.stringify({
        provider: pick.target.slug,
        credential: pick.target.credential.id,
        ...(candidateId !== pick.target.slug ? { candidate: candidateId } : {}),
      } satisfies Binding),
      ttlMs,
    ]);
  };
  const reuseBinding = (binding: Binding): RoutingPick | undefined => {
    const candidateId = binding.candidate ?? binding.provider;
    if (
      !highestPriorityTier(available).some(
        (candidate) => selectionCandidateId(candidate) === candidateId,
      )
    ) {
      return undefined;
    }
    const credential = usable
      .get(candidateId)!
      .find((credential) => credential.id === binding.credential);
    return credential ? target(candidateId, credential) : undefined;
  };

  const primaryRaw = raw.get(primaryKey);
  const binding = primaryRaw ? (JSON.parse(primaryRaw) as Binding) : undefined;
  if (binding) {
    const reused = reuseBinding(binding);
    if (reused?.ok) {
      bind(primaryKey, reused);
      return finish(reused);
    }

    // Under `quota`, a transiently unavailable binding fails over for this request only.
    const boundCandidate = binding.candidate ?? binding.provider;
    const block = blocks.get(targetKey(boundCandidate, binding.credential));
    const configured =
      providerByCandidateId
        .get(boundCandidate)
        ?.credentials.some((credential) => credential.id === binding.credential) ?? false;
    const hardBlocked = !configured || (block !== undefined && HARD_BLOCK_REASONS[block.reason]);
    const picked = await pickNew();
    if (settings.sessionAffinityRebindOn === "quota" && !hardBlocked) return finish(picked);
    if (picked.ok) bind(primaryKey, picked);
    return finish(picked);
  }

  // A previous-turn hash or a parent session may already be bound.
  let picked: RoutingPick | undefined;
  if (fallbackKey && (!session.isSubagent || settings.sessionAffinitySubagents)) {
    const fallbackRaw = raw.get(fallbackKey);
    if (fallbackRaw) picked = reuseBinding(JSON.parse(fallbackRaw) as Binding);
  }
  picked ??= await pickNew();
  if (!picked.ok) return finish(picked);

  bind(primaryKey, picked);
  // Subagents never move or extend the parent binding.
  if (fallbackKey && !session.isSubagent) bind(fallbackKey, picked);
  return finish(picked);
}

/**
 * Explain why no credential is available. `retryAfterMs` is 0 when an untried-this-round
 * credential would be available again immediately, otherwise the soonest cooldown end.
 */
function unavailableDetails(
  providers: RoutingCandidate[],
  blocks: Map<string, ActiveBlock>,
  excluded: ReadonlySet<string>,
  now: number,
) {
  const waits: number[] = [];
  let allTried = true;
  for (const provider of providers) {
    for (const credential of provider.credentials) {
      const key = targetKey(routableCandidateId(provider), credential.id);
      const block = blocks.get(key);
      waits.push(block ? block.until - now : 0);
      if (block || !excluded.has(key)) allTried = false;
    }
  }
  return {
    retryAfterMs: Math.min(...waits),
    message: allTried
      ? "Every eligible provider failed for this request."
      : "Every eligible provider is cooling down after upstream failures.",
  };
}

/** Routing consequence of one attempt, as reported by the failover loop. */
export type AttemptReport =
  | { type: "success" }
  | ({ type: "failure"; status?: number; message: string } & Pick<
      FailureDecision,
      "reason" | "retryAfterMs" | "credentialScope" | "forceCooldown" | "rebindOnQuota"
    >);

/**
 * Record one attempt outcome for a provider credential. Failures schedule cooldowns (unless
 * cooling is disabled) and drop the session binding per `sessionAffinityRebindOn`. Successes clear
 * cooldowns recorded before the attempt was dispatched, so a slow success cannot erase a newer
 * failure; an active credential-wide window outlives unrelated successes. The owner's routing
 * view is invalidated when a cooldown appears or clears.
 */
export async function reportAttempt(
  kv: Kv,
  plan: RoutingPlan,
  attempt: {
    target: Pick<RoutableTarget, "slug" | "candidateId" | "routing" | "credential">;
    dispatchedAt: number;
    session?: RoutingSession;
    outcome: AttemptReport;
  },
): Promise<void> {
  const { workspaceId, model, settings } = plan;
  const provider = attempt.target.slug;
  const candidate = routableCandidateId(attempt.target);
  const credential = attempt.target.credential.id;
  const routing: ProviderRouting = attempt.target.routing;
  const outcome = attempt.outcome;

  for (let tries = 1; ; tries++) {
    const now = Date.now();
    const checks: Check[] = [];
    const writes: Write[] = [];
    const index: Required<IndexChange> = { add: [], remove: [] };

    if (outcome.type === "success") {
      const ids = [ALL_MODELS, model].map((scope) => cooldownId(candidate, credential, scope));
      const values = await readKeys(
        kv,
        ids.map((id) => cooldownKey(workspaceId, id)),
      );
      ids.forEach((id, position) => {
        const value = values[position];
        if (!value) return;
        const record = JSON.parse(value) as StoredCooldown;
        if (record.recordedAt > attempt.dispatchedAt) return;
        if (record.model === ALL_MODELS && record.nextRetryAt > now) return;
        const key = cooldownKey(workspaceId, id);
        checks.push([key, value]);
        writes.push([key, null, 0]);
        index.remove.push(id);
      });
    } else {
      const session = settings.sessionAffinity ? attempt.session : undefined;
      const bindingKey = session && sessionKey(workspaceId, session.primary, model, plan.tier);
      const cooling = !settings.disableCooling && !routing.disableCooling && outcome.reason;
      const credentialWide =
        outcome.reason === "unauthorized" ||
        outcome.reason === "payment_required" ||
        (outcome.reason === "quota" && outcome.credentialScope && !routing.modelLevelCooling);
      const id = cooldownId(candidate, credential, credentialWide ? ALL_MODELS : model);
      const key = cooldownKey(workspaceId, id);
      const [cooldownRaw = null, bindingRaw = null] = await readKeys(
        kv,
        bindingKey ? [key, bindingKey] : [key],
      );

      if (bindingKey && bindingRaw) {
        const binding = JSON.parse(bindingRaw) as Binding;
        const rebind = settings.sessionAffinityRebindOn === "any" || outcome.rebindOnQuota;
        if (
          rebind &&
          (binding.candidate ?? binding.provider) === candidate &&
          binding.credential === credential
        ) {
          checks.push([bindingKey, bindingRaw]);
          writes.push([bindingKey, null, 0]);
        }
      }

      if (cooling && outcome.reason) {
        const existing = cooldownRaw ? (JSON.parse(cooldownRaw) as StoredCooldown) : null;
        const window = nextCooldown(
          existing,
          { ...outcome, action: "continue", retryRound: false },
          settings.transientErrorCooldownSeconds,
          now,
        );
        if (window) {
          const record: StoredCooldown = {
            provider,
            ...(candidate !== provider ? { candidate } : {}),
            credential,
            model: credentialWide ? ALL_MODELS : model,
            reason: outcome.reason,
            nextRetryAt: window.nextRetryAt,
            backoffLevel: window.backoffLevel,
            ...(outcome.status !== undefined ? { status: outcome.status } : {}),
            message: outcome.message,
            recordedAt: now,
          };
          const expiresAt = window.nextRetryAt + COOLDOWN_RETENTION_MS;
          checks.push([key, cooldownRaw]);
          writes.push([key, JSON.stringify(record), expiresAt - now]);
          index.add.push([id, expiresAt]);
        }
      }
    }

    if (writes.length === 0) return;
    const indexed = index.add.length > 0 || index.remove.length > 0;
    if (await applyWrites(kv, workspaceId, checks, writes, indexed ? index : undefined, now)) {
      if (indexed) {
        await invalidate(kv, [plan.ownerId], [routingConfigurationKey(workspaceId)]);
      }
      return;
    }
    if (tries >= MAX_WRITE_ATTEMPTS) {
      console.warn("[gateway] routing report contention; outcome not recorded", {
        workspace: workspaceId,
      });
      return;
    }
  }
}

/** Query key of `gateway.routing.configuration` for one workspace. */
export function routingConfigurationKey(workspace: string) {
  return { path: ["gateway", "routing", "configuration"], input: { workspace } };
}

/** The workspace's stored cooldown records (active and recently expired), at most 500. */
export async function listCooldowns(kv: Kv, workspaceId: string): Promise<CooldownRecord[]> {
  const indexKey = cooldownIndexKey(workspaceId);
  const ids = (await kv.command("ZRANGE", [
    indexKey,
    String(Date.now()),
    "+inf",
    "BYSCORE",
    "LIMIT",
    "0",
    String(MAX_LISTED_COOLDOWNS),
  ])) as string[];
  const values = await readKeys(
    kv,
    ids.map((id) => cooldownKey(workspaceId, id)),
  );
  return ids.flatMap((id, position) => {
    const value = values[position];
    if (!value) return [];
    const { candidate: _candidate, ...record } = JSON.parse(value) as StoredCooldown;
    return [{ id, ...record }];
  });
}

/**
 * Clear one cooldown, or every cooldown of a provider (all credentials and models) when `id` is
 * omitted, resetting their backoff. An id of another provider is ignored, as Convex did.
 */
export async function resetCooldowns(
  kv: Kv,
  workspaceId: string,
  provider: string,
  id?: string,
): Promise<void> {
  // Candidate ids are the slug, or `slug~offerKey` for Radium Local AI engine offers.
  const isProviderMember = (member: string) =>
    member.startsWith(`${provider}/`) || member.startsWith(`${provider}~`);
  const indexKey = cooldownIndexKey(workspaceId);
  const ids =
    id === undefined
      ? ((await kv.command("ZRANGE", [indexKey, "0", "-1"])) as string[]).filter(isProviderMember)
      : isProviderMember(id)
        ? [id]
        : [];
  if (ids.length === 0) return;
  await kv.delete(...ids.map((member) => cooldownKey(workspaceId, member)));
  await kv.command("ZREM", [indexKey, ...ids]);
}
