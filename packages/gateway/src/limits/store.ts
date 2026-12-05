import type { CooldownReason } from "contracts/routing/settings";
import type { LimitObservation, Meter } from "contracts/limits/meters";
import { DEFAULT_LIMIT_SETTINGS, type LimitSettings } from "contracts/limits/settings";
import { and, eq, isNull, sql } from "drizzle-orm";

import {
  chatCompletions,
  credentialLimits,
  type WorkspaceCredentialRow,
  type WorkspaceProviderRow,
  workspaceCredentials,
  workspaceProviders,
} from "../db/schema/gateway";
import { workspaceSettings } from "platform/db/schema/workspaces";
import type { GatewayNotify } from "../deps";
import { credentialDisplayName } from "../gateway/credentials";
import type { Database } from "platform/ports/types";
import type { LimitAdapter } from "./adapter";
import { limitAdapter } from "./adapters";
import { type LimitEvent, recordLimitEvent } from "./events";
import { evaluateAlerts, mergeMeters, periodEnd, periodStart, shouldSkipWrite } from "./meters";

/** Meter ID of the owner's metered budget. */
export const BUDGET_METER = "budget";

/** The persisted usage-limit snapshot of one credential. */
export type LimitRow = typeof credentialLimits.$inferSelect;

/**
 * Create a credential's snapshot row if it is missing; pollable rows are due immediately. Called
 * in the transaction that inserts the credential, so every credential has a row from the start
 * (the usage recorder and budget setter rely on it).
 */
export async function createLimitRow(
  db: Database,
  credential: Pick<WorkspaceCredentialRow, "id" | "workspaceId" | "provider">,
): Promise<void> {
  const [provider] = await db
    .select({ snapshot: workspaceProviders.snapshot })
    .from(workspaceProviders)
    .where(
      and(
        eq(workspaceProviders.workspaceId, credential.workspaceId),
        eq(workspaceProviders.slug, credential.provider),
      ),
    )
    .limit(1);
  await insertLimitRow(db, credential, provider && limitAdapter(provider.snapshot), Date.now());
}

async function insertLimitRow(
  db: Database,
  credential: Pick<WorkspaceCredentialRow, "id" | "workspaceId" | "provider">,
  adapter: LimitAdapter | undefined,
  now: number,
) {
  await db
    .insert(credentialLimits)
    .values({
      credentialId: credential.id,
      workspaceId: credential.workspaceId,
      provider: credential.provider,
      updatedAt: new Date(now),
      nextPollAt: adapter?.poll ? new Date(now) : null,
    })
    .onConflictDoNothing();
}

/** Everything {@link updateSnapshot} needs about one credential, with its snapshot row locked. */
export type SnapshotTarget = {
  /** Locked for the transaction: read-modify-write of meters and alerts must not interleave. */
  row: LimitRow;
  credential: WorkspaceCredentialRow;
  /** `undefined` when the provider was removed or never configured. */
  provider?: WorkspaceProviderRow;
  adapter?: LimitAdapter;
  providerName: string;
  settings: LimitSettings;
};

/**
 * Load a credential, its provider, the workspace thresholds and its snapshot row (created when
 * missing, then locked `FOR UPDATE`). Must run in a transaction. `undefined` when the credential
 * no longer exists.
 */
export async function loadSnapshotTarget(
  tx: Database,
  credentialId: string,
  now: number,
): Promise<SnapshotTarget | undefined> {
  const [found] = await tx
    .select({
      credential: workspaceCredentials,
      provider: workspaceProviders,
      limits: workspaceSettings.limits,
    })
    .from(workspaceCredentials)
    .leftJoin(
      workspaceProviders,
      and(
        eq(workspaceProviders.workspaceId, workspaceCredentials.workspaceId),
        eq(workspaceProviders.slug, workspaceCredentials.provider),
        isNull(workspaceProviders.deletedAt),
      ),
    )
    .leftJoin(
      workspaceSettings,
      eq(workspaceSettings.workspaceId, workspaceCredentials.workspaceId),
    )
    .where(eq(workspaceCredentials.id, credentialId))
    .limit(1);
  if (!found) return undefined;

  const { credential } = found;
  const provider = found.provider ?? undefined;
  const adapter = provider && limitAdapter(provider.snapshot);

  const lock = () =>
    tx
      .select()
      .from(credentialLimits)
      .where(eq(credentialLimits.credentialId, credential.id))
      .for("update");
  let [row] = await lock();
  if (!row) {
    await insertLimitRow(tx, credential, adapter, now);
    [row] = await lock();
  }

  return {
    row: row!,
    credential,
    provider,
    adapter,
    providerName: provider?.snapshot.name ?? credential.provider,
    settings: found.limits ?? DEFAULT_LIMIT_SETTINGS,
  };
}

export type SnapshotUpdate = {
  observation?: LimitObservation & {
    /** A poll: drop upstream meters it no longer reports (except `retain`). */
    complete?: boolean;
    retain?: string[];
    /** From real traffic: subject to write throttling and marks `passiveAt`. */
    passive?: boolean;
  };
  /** Meter IDs to drop (budget cleared, limit key removed). */
  removeMeters?: string[];
  /** Credential health learned from an attempt or poll. */
  health?: { ok: true } | { ok: false; status: number; detail?: string };
  /** Other row columns to write; any field forces the write. */
  fields?: Partial<Omit<LimitRow, "credentialId" | "workspaceId" | "provider">>;
};

/** Identity and snapshot fields shared by every event of one credential. */
export function eventBase(
  target: SnapshotTarget,
  snapshot: { meters: Meter[]; plan?: string | null },
  now: number,
) {
  return {
    workspaceId: target.credential.workspaceId,
    provider: { slug: target.credential.provider, name: target.providerName },
    credential: { id: target.credential.id, name: credentialDisplayName(target.credential) },
    snapshot: {
      meters: snapshot.meters,
      ...(snapshot.plan ? { plan: snapshot.plan } : {}),
    },
    settings: target.settings,
    occurredAt: now,
  } satisfies Partial<LimitEvent>;
}

/**
 * Apply one observation to a credential snapshot: merge meters, evaluate thresholds with
 * hysteresis, track credential expiry, and record the resulting events. Passive-only updates
 * are throttled (see {@link shouldSkipWrite}) unless an alert or other state changed.
 */
export async function updateSnapshot(
  tx: Database,
  target: SnapshotTarget,
  update: SnapshotUpdate,
  now: number,
  notify?: GatewayNotify,
): Promise<void> {
  const { row, settings } = target;
  const previous = row.meters;
  let meters = previous;
  if (update.removeMeters?.length) {
    const removed = new Set(update.removeMeters);
    meters = meters.filter((meter) => !removed.has(meter.id));
  }
  const observation = update.observation;
  if (observation) {
    meters = mergeMeters(meters, observation.meters, {
      complete: observation.complete,
      retain: observation.retain,
    });
  }
  const plan = observation?.plan ?? row.plan;
  const { alerts, transitions } = evaluateAlerts(previous, meters, row.alerts, settings);

  let expiredAt = row.expiredAt;
  const healthEvents: Array<Pick<LimitEvent, "kind" | "status" | "detail">> = [];
  if (update.health?.ok && expiredAt !== null) {
    expiredAt = null;
    healthEvents.push({ kind: "credential_restored" });
  } else if (update.health && !update.health.ok && expiredAt === null) {
    expiredAt = new Date(now);
    healthEvents.push({
      kind: "credential_expired",
      status: update.health.status,
      detail: update.health.detail,
    });
  }

  const stateChanged =
    transitions.length > 0 ||
    healthEvents.length > 0 ||
    plan !== row.plan ||
    meters.length !== previous.length ||
    JSON.stringify(alerts) !== JSON.stringify(row.alerts) ||
    update.fields !== undefined;
  if (
    observation?.passive &&
    shouldSkipWrite({
      previous,
      next: meters,
      lastWriteAt: row.updatedAt.getTime(),
      now,
      stateChanged,
    })
  ) {
    return;
  }

  await tx
    .update(credentialLimits)
    .set({
      meters,
      plan,
      alerts,
      expiredAt,
      updatedAt: new Date(now),
      ...(observation?.passive ? { passiveAt: new Date(now) } : {}),
      ...update.fields,
    })
    .where(eq(credentialLimits.credentialId, row.credentialId));

  const base = eventBase(target, { meters, plan }, now);
  for (const transition of transitions) {
    await recordLimitEvent(tx, { ...base, ...transition }, notify);
  }
  for (const event of healthEvents) {
    await recordLimitEvent(tx, { ...base, ...event }, notify);
  }
}

/**
 * Record the limit side of one routed attempt: meters captured from the upstream response, and
 * credential health (401 → expired, success → restored). Advisory: the routing caller treats a
 * failure as non-fatal. The first attempt of a credential without a row creates it so idle
 * credentials are polled afterwards.
 */
export async function recordAttemptLimits(
  db: Database,
  args: {
    workspaceId: string;
    provider: string;
    credentialId: string;
    observation?: LimitObservation;
    outcome:
      | { type: "success" }
      | { type: "failure"; status?: number; reason?: CooldownReason; message: string };
  },
  notify?: GatewayNotify,
): Promise<void> {
  const { observation, outcome } = args;
  const unauthorized = outcome.type === "failure" && outcome.status === 401;

  // Most attempts change nothing: decide from one cheap read before taking a lock.
  const [current] = await db
    .select({ expiredAt: credentialLimits.expiredAt })
    .from(credentialLimits)
    .where(eq(credentialLimits.credentialId, args.credentialId));
  const healthChange =
    !current ||
    (outcome.type === "success" && current.expiredAt !== null) ||
    (unauthorized && current.expiredAt === null);
  if (!observation?.meters.length && !observation?.plan && !healthChange) return;

  const now = Date.now();
  await db.transaction(async (tx) => {
    const target = await loadSnapshotTarget(tx, args.credentialId, now);
    if (!target) return;
    await updateSnapshot(
      tx,
      target,
      {
        ...(observation ? { observation: { ...observation, passive: true } } : {}),
        ...(outcome.type === "success"
          ? { health: { ok: true } }
          : unauthorized
            ? { health: { ok: false, status: 401, detail: outcome.message } }
            : {}),
      },
      now,
      notify,
    );
  });
}

/** Store the plan an OAuth login reported; later headers and polls replace it with live data. */
export async function recordLoginPlan(db: Database, credentialId: string, plan: string) {
  await db
    .update(credentialLimits)
    .set({ plan })
    .where(
      and(
        eq(credentialLimits.credentialId, credentialId),
        sql`${credentialLimits.plan} is distinct from ${plan}`,
      ),
    );
}

/**
 * The metered budget meter: Radium's recorded cost for the credential in the current period, in
 * one aggregate. `undefined` without a budget, or when any completion of the period has no cost
 * (a partial sum must not masquerade as a complete budget).
 */
export async function budgetMeter(
  db: Database,
  credential: Pick<WorkspaceCredentialRow, "id" | "budget">,
  now: number,
): Promise<Meter | undefined> {
  const budget = credential.budget;
  if (!budget) return undefined;
  const start = periodStart(budget.period, now);
  const end = periodEnd(budget.period, now);
  const [totals] = await db
    .select({
      used: sql<number>`coalesce(sum(${chatCompletions.cost}), 0)`.mapWith(Number),
      unpriced: sql<number>`count(*) filter (where ${chatCompletions.cost} is null)`.mapWith(
        Number,
      ),
    })
    .from(chatCompletions)
    .where(
      and(
        eq(chatCompletions.credentialId, credential.id),
        sql`${chatCompletions.createdAt} >= ${new Date(start)}`,
      ),
    );
  if (!totals || totals.unpriced > 0) return undefined;
  return {
    id: BUDGET_METER,
    label: `Budget (${budget.period})`,
    scope: "credential",
    unit: "usd",
    used: totals.used,
    limit: budget.amount,
    windowSeconds: (end - start) / 1000,
    resetsAt: end,
    source: "metered",
    observedAt: now,
  };
}

/**
 * Recompute (or, without a budget, remove) a credential's budget meter, fire thresholds, and
 * clear the pending flag. Runs in a transaction; the snapshot row lock makes the clear safe
 * against completions recorded concurrently (their flag update waits and re-sets it).
 */
export async function refreshBudget(
  tx: Database,
  credentialId: string,
  now: number,
  notify?: GatewayNotify,
) {
  const target = await loadSnapshotTarget(tx, credentialId, now);
  if (!target) return;
  const meter = await budgetMeter(tx, target.credential, now);
  await updateSnapshot(
    tx,
    target,
    meter
      ? {
          observation: { meters: [meter] },
          fields: { budgetResetsAt: new Date(meter.resetsAt!), budgetPendingAt: null },
        }
      : {
          removeMeters: [BUDGET_METER],
          fields: { budgetResetsAt: null, budgetPendingAt: null },
        },
    now,
    notify,
  );
}
