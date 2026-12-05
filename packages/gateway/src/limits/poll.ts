import type { Meter } from "contracts/limits/meters";
import { and, asc, eq, isNotNull, isNull, lte, or } from "drizzle-orm";

import {
  credentialLimits,
  type WorkspaceCredentialRow,
  workspaceCredentials,
  workspaceProviders,
} from "../db/schema/gateway";
import { limitKeySecretName, readStoredValues } from "../gateway/credentials";
import { boundedMessage } from "../gateway/routing/failures";
import type { Database } from "platform/ports/types";
import { workspaceProviderSecretNamespace } from "platform/secrets/namespaces";
import type { SecretStore } from "platform/secrets/store";
import type { GatewayNotify } from "../deps";
import { LimitPollError, type LimitPollDeps } from "./adapter";
import { limitAdapter } from "./adapters";
import { recordLimitEvent } from "./events";
import { eventBase, loadSnapshotTarget, refreshBudget, updateSnapshot } from "./store";

const MINUTE = 60 * 1000;
/** Credentials claimed per task run; bounds one run's upstream fan-out. */
const POLL_BATCH = 25;
/** Budgets recomputed per task run. */
const BUDGET_BATCH = 100;
/** Passive data younger than this makes a scheduled poll unnecessary. */
const PASSIVE_FRESH_MS = 10 * MINUTE;
/** A claimed poll that never reported is retried after this. */
const POLL_LEASE_MS = 5 * MINUTE;
/** Scheduled polls are due slightly early so the task's cron never skips a cycle. */
const CRON_SLACK_MS = 30 * 1000;
const BACKOFF_BASE_MS = 5 * MINUTE;
const BACKOFF_MAX_MS = 60 * MINUTE;
/** Owner refreshes are limited to one per credential per minute. */
const REFRESH_MIN_INTERVAL_MS = MINUTE;

/** A credential claimed for a poll, with the material the adapter needs. */
export type PollTarget = {
  credentialId: string;
  provider: { npm: string; api?: string; oauth_flow?: string };
  env: string[];
  values: Record<string, string>;
  limitKey?: string;
};

export type PollOutcome =
  | {
      ok: true;
      meters: Meter[];
      plan?: string;
      retain?: string[];
      partialError?: { message: string; status?: number };
      expired?: boolean;
    }
  | { ok: false; message: string; status?: number };

/** Raised by {@link claimRefresh}; `tooSoon` carries the seconds to wait. */
export class RefreshRejected extends Error {
  constructor(
    readonly reason: "not_found" | "no_endpoint" | "unreadable" | "too_soon",
    message: string,
  ) {
    super(message);
    this.name = "RefreshRejected";
  }
}

/** Exponential poll backoff: 5 minutes after the first failure, doubling, at most an hour. */
export function pollBackoffMs(failures: number) {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
}

/** Credential values and limit key for a poll; `undefined` when the secret is unreadable. */
async function pollTargetFor(
  deps: { db: Database; secrets: SecretStore },
  credential: WorkspaceCredentialRow,
  provider: { npm: string; api?: string; oauth_flow?: string; env: string[] },
): Promise<PollTarget | undefined> {
  const values = await readStoredValues(deps, credential);
  if (!values) return undefined;

  let limitKey: string | undefined;
  if (credential.limitKeyPreview) {
    try {
      const stored = await deps.secrets.get(deps.db, {
        namespace: workspaceProviderSecretNamespace(credential.workspaceId, credential.provider),
        name: limitKeySecretName(credential.id),
      });
      if (stored.ok) limitKey = stored.value;
    } catch {
      // An unreadable limit key only costs the balance meter; the poll proceeds without it.
    }
  }
  return {
    credentialId: credential.id,
    provider: {
      npm: provider.npm,
      ...(provider.api !== undefined ? { api: provider.api } : {}),
      ...(provider.oauth_flow !== undefined ? { oauth_flow: provider.oauth_flow } : {}),
    },
    env: provider.env,
    values,
    ...(limitKey !== undefined ? { limitKey } : {}),
  };
}

/**
 * Recompute budget meters that are pending (a completion was recorded) or whose period ended,
 * one transaction per batch. Rows another run holds are skipped, not waited on.
 */
export async function refreshDueBudgets(
  db: Database,
  now: number,
  notify?: GatewayNotify,
): Promise<number> {
  return await db.transaction(async (tx) => {
    const due = await tx
      .select({ credentialId: credentialLimits.credentialId })
      .from(credentialLimits)
      .where(
        or(
          isNotNull(credentialLimits.budgetPendingAt),
          lte(credentialLimits.budgetResetsAt, new Date(now)),
        ),
      )
      .orderBy(asc(credentialLimits.budgetPendingAt))
      .limit(BUDGET_BATCH)
      .for("update", { skipLocked: true });
    for (const { credentialId } of due) await refreshBudget(tx, credentialId, now, notify);
    return due.length;
  });
}

/**
 * Claim credentials due for a scheduled poll: rows are locked `FOR UPDATE SKIP LOCKED` and leased
 * (`next_poll_at` moves forward in the same transaction), so concurrent runs never take the same
 * credential. Rows of disabled credentials or providers, of providers without a pollable adapter,
 * and with passive data under 10 minutes old are rescheduled instead of claimed.
 */
export async function claimDuePolls(
  deps: { db: Database; secrets: SecretStore },
  now: number,
): Promise<PollTarget[]> {
  return await deps.db.transaction(async (tx) => {
    const due = await tx
      .select({
        row: credentialLimits,
        credential: workspaceCredentials,
        provider: workspaceProviders,
      })
      .from(credentialLimits)
      .innerJoin(workspaceCredentials, eq(workspaceCredentials.id, credentialLimits.credentialId))
      .leftJoin(
        workspaceProviders,
        and(
          eq(workspaceProviders.workspaceId, workspaceCredentials.workspaceId),
          eq(workspaceProviders.slug, workspaceCredentials.provider),
          isNull(workspaceProviders.deletedAt),
        ),
      )
      .where(
        and(
          isNotNull(credentialLimits.nextPollAt),
          lte(credentialLimits.nextPollAt, new Date(now)),
        ),
      )
      .orderBy(asc(credentialLimits.nextPollAt))
      .limit(POLL_BATCH)
      .for("update", { of: credentialLimits, skipLocked: true });

    const targets: PollTarget[] = [];
    const reschedule = (credentialId: string, nextPollAt: number | null) =>
      tx
        .update(credentialLimits)
        .set({ nextPollAt: nextPollAt === null ? null : new Date(nextPollAt) })
        .where(eq(credentialLimits.credentialId, credentialId));

    for (const { row, credential, provider } of due) {
      const adapter = provider && limitAdapter(provider.snapshot);
      if (!provider || !adapter?.poll) {
        await reschedule(row.credentialId, null);
        continue;
      }
      const next = now + adapter.pollIntervalMs - CRON_SLACK_MS;
      if (!provider.enabled || !credential.enabled) {
        await reschedule(row.credentialId, next);
        continue;
      }
      if (row.passiveAt && now - row.passiveAt.getTime() < PASSIVE_FRESH_MS) {
        await reschedule(row.credentialId, row.passiveAt.getTime() + PASSIVE_FRESH_MS);
        continue;
      }
      const target = await pollTargetFor(
        { db: tx, secrets: deps.secrets },
        credential,
        provider.snapshot,
      );
      if (!target) {
        await reschedule(row.credentialId, next);
        continue;
      }
      await tx
        .update(credentialLimits)
        .set({ nextPollAt: new Date(now + POLL_LEASE_MS), pollAttemptAt: new Date(now) })
        .where(eq(credentialLimits.credentialId, row.credentialId));
      targets.push(target);
    }
    return targets;
  });
}

/**
 * Claim an owner refresh: at most one poll per credential per minute. Throws
 * {@link RefreshRejected} when the credential is not in the workspace, its provider has no usage
 * endpoint, its values are unreadable, or it was polled less than a minute ago.
 */
export async function claimRefresh(
  deps: { db: Database; secrets: SecretStore },
  args: { workspaceId: string; credentialId: string },
  now: number,
): Promise<PollTarget> {
  return await deps.db.transaction(async (tx) => {
    const target = await loadSnapshotTarget(tx, args.credentialId, now);
    if (!target || target.credential.workspaceId !== args.workspaceId) {
      throw new RefreshRejected("not_found", "Credential not found.");
    }
    if (!target.provider || !target.adapter?.poll) {
      throw new RefreshRejected("no_endpoint", "This provider has no usage endpoint to refresh.");
    }
    const last = Math.max(
      target.row.polledAt?.getTime() ?? 0,
      target.row.pollAttemptAt?.getTime() ?? 0,
    );
    if (now - last < REFRESH_MIN_INTERVAL_MS) {
      const seconds = Math.ceil((REFRESH_MIN_INTERVAL_MS - (now - last)) / 1000);
      throw new RefreshRejected("too_soon", `Refreshed too recently; try again in ${seconds}s.`);
    }
    const pollTarget = await pollTargetFor(
      { db: tx, secrets: deps.secrets },
      target.credential,
      target.provider.snapshot,
    );
    if (!pollTarget) {
      throw new RefreshRejected("unreadable", "The credential's stored values are unreadable.");
    }
    await tx
      .update(credentialLimits)
      .set({ nextPollAt: new Date(now + POLL_LEASE_MS), pollAttemptAt: new Date(now) })
      .where(eq(credentialLimits.credentialId, args.credentialId));
    return pollTarget;
  });
}

/**
 * Store a poll outcome. Success replaces upstream meters (keeping metered budgets), clears the
 * error streak, and restores an expired credential; failure keeps the last meters, stores
 * `pollError`, backs off, and fires `credential_expired` (401/403) or one `poll_failed` per streak.
 */
export async function recordPoll(
  db: Database,
  credentialId: string,
  result: PollOutcome,
  now: number,
  notify?: GatewayNotify,
): Promise<void> {
  await db.transaction(async (tx) => {
    const target = await loadSnapshotTarget(tx, credentialId, now);
    if (!target) return;
    const interval = target.adapter?.pollIntervalMs;

    if (result.ok) {
      await updateSnapshot(
        tx,
        target,
        {
          observation: {
            meters: result.meters,
            ...(result.plan !== undefined ? { plan: result.plan } : {}),
            complete: true,
            retain: result.retain,
          },
          health: result.expired
            ? { ok: false, status: 401, detail: "the key has expired" }
            : { ok: true },
          fields: {
            polledAt: new Date(now),
            pollFailures: 0,
            pollError: result.partialError ? { ...result.partialError, at: now } : null,
            nextPollAt: interval !== undefined ? new Date(now + interval - CRON_SLACK_MS) : null,
          },
        },
        now,
        notify,
      );
      return;
    }

    const failures = target.row.pollFailures + 1;
    const unauthorized = result.status === 401 || result.status === 403;
    await updateSnapshot(
      tx,
      target,
      {
        ...(unauthorized
          ? { health: { ok: false, status: result.status!, detail: result.message } }
          : {}),
        fields: {
          pollFailures: failures,
          pollError: {
            message: result.message,
            ...(result.status !== undefined ? { status: result.status } : {}),
            at: now,
          },
          nextPollAt: interval !== undefined ? new Date(now + pollBackoffMs(failures)) : null,
        },
      },
      now,
      notify,
    );
    if (failures === 1 && !unauthorized) {
      await recordLimitEvent(
        tx,
        {
          ...eventBase(target, target.row, now),
          kind: "poll_failed",
          ...(result.status !== undefined ? { status: result.status } : {}),
          detail: result.message,
        },
        notify,
      );
    }
  });
}

/** Poll one claimed credential and store the outcome. Poll failures are stored, not thrown. */
export async function pollAndRecord(deps: LimitPollDeps, target: PollTarget): Promise<void> {
  const adapter = limitAdapter(target.provider);
  let result: PollOutcome;
  try {
    if (!adapter?.poll) throw new LimitPollError("This provider has no usage endpoint.");
    const polled = await adapter.poll(
      deps,
      { env: target.env, values: target.values, limitKey: target.limitKey },
      Date.now(),
    );
    result = { ok: true, ...polled };
  } catch (error) {
    result = {
      ok: false,
      message: boundedMessage(error instanceof Error ? error.message : String(error)),
      ...(error instanceof LimitPollError && error.status !== undefined
        ? { status: error.status }
        : {}),
    };
  }
  await recordPoll(deps.db, target.credentialId, result, Date.now(), deps.notify);
}

/** Scheduled entry point: recompute due budgets, then poll every due credential (bounded batch). */
export async function runLimitsPoll(
  deps: LimitPollDeps,
): Promise<{ budgets: number; polled: number }> {
  const now = Date.now();
  const budgets = await refreshDueBudgets(deps.db, now, deps.notify);
  const targets = await claimDuePolls(deps, now);
  await Promise.all(targets.map((target) => pollAndRecord(deps, target)));
  return { budgets, polled: targets.length };
}
