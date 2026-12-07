import type { LimitEventKind, Meter } from "contracts/limits/meters";
import type { LimitSettings } from "contracts/limits/settings";
import { limitNotificationBody } from "contracts/notifications/contract";
import { and, eq, isNull, lt } from "drizzle-orm";

import { newId } from "platform/db/id";
import { limitEvents } from "../db/schema/gateway";
import { workspaces } from "platform/db/schema/workspaces";
import type { GatewayNotify } from "../deps";
import type { Database } from "platform/ports/types";
import { meterFraction } from "./meters";

/** Everything a limit event carries; stored whole so delivery channels need no other reads. */
export type LimitEvent = {
  workspaceId: string;
  kind: LimitEventKind;
  provider: { slug: string; name: string };
  credential: { id: string; name: string };
  /** Meter after the change (threshold and reset events). */
  meter?: Meter;
  /** Meter before the change. */
  previous?: Meter;
  /** Percent points, or USD for balance meters. */
  threshold?: number;
  /** Upstream HTTP status (credential and poll events). */
  status?: number;
  /** Bounded upstream error message (credential and poll events); part of the message only. */
  detail?: string;
  /** The credential's full snapshot when the event fired. */
  snapshot: { meters: Meter[]; plan?: string };
  settings: LimitSettings;
  /** Epoch ms. */
  occurredAt: number;
};

/**
 * Record one limit event with its complete payload and notify the workspace owner. This is the
 * single trigger point for limit events: threshold crossings, resets, credential expiry and
 * restoration, and poll failures all come through here, so notification delivery attaches in one
 * place. Limits and credentials are owner-managed, so only the owner is told, and an archived
 * workspace stays quiet. Callers pass their transaction: the event and its notification commit
 * together, and a failed notification rolls back only its savepoint (the host wires its
 * best-effort notify as the `notify` port). The owner's open Tabs are told by a job, since no
 * hook runs after the callers' commit. Without a `notify` port the event is still recorded.
 */
export async function recordLimitEvent(
  db: Database,
  event: LimitEvent,
  notify?: GatewayNotify,
): Promise<string> {
  const id = newId();
  await db.insert(limitEvents).values({
    id,
    workspaceId: event.workspaceId,
    kind: event.kind,
    provider: event.provider.slug,
    providerName: event.provider.name,
    credentialId: event.credential.id,
    credentialName: event.credential.name,
    meter: event.meter ?? null,
    previous: event.previous ?? null,
    threshold: event.threshold ?? null,
    status: event.status ?? null,
    message: limitEventMessage(event),
    snapshot: event.snapshot,
    settings: event.settings,
    occurredAt: new Date(event.occurredAt),
  });
  const [workspace] = await db
    .select({ ownerId: workspaces.ownerId })
    .from(workspaces)
    .where(and(eq(workspaces.id, event.workspaceId), isNull(workspaces.archivedAt)));
  if (workspace && notify) {
    await notify(db, {
      userId: workspace.ownerId,
      workspaceId: event.workspaceId,
      kind: event.kind,
      body: limitNotificationBody({
        credential: event.credential.name,
        provider: event.provider.name,
        meter: event.meter?.label,
      }),
      announceByJob: true,
    });
  }
  return id;
}

function formatDuration(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function formatAmount(meter: Meter, value: number) {
  if (meter.unit === "usd") return `$${value.toFixed(2)}`;
  if (meter.unit === "credits") return `${Number(value.toFixed(2))} credits`;
  if (meter.unit === "requests") return `${Math.round(value)} requests`;
  return `${Math.round(value)}%`;
}

/** Current level: `82%` for limited meters, the remaining amount for balances. */
function meterLevel(meter: Meter) {
  const fraction = meterFraction(meter);
  if (fraction !== undefined) return `${Math.round(fraction * 100)}%`;
  if (meter.remaining !== undefined) return formatAmount(meter, meter.remaining);
  return undefined;
}

function resetSuffix(meter: Meter, now: number) {
  return meter.resetsAt !== undefined && meter.resetsAt > now
    ? ` (resets in ${formatDuration(meter.resetsAt - now)})`
    : "";
}

/** Human sentence for an event, e.g. "Work account: Weekly limit at 82% (resets in 3d)". */
export function limitEventMessage(event: LimitEvent) {
  const name = event.credential.name;
  const meter = event.meter;
  const status = event.status !== undefined ? ` (${event.status})` : "";
  const detail = event.detail ? `: ${event.detail}` : "";

  switch (event.kind) {
    case "credential_expired":
      return `${name}: ${event.provider.name} rejected the credential${status}; reconnect or replace it${detail}`;
    case "credential_restored":
      return `${name}: ${event.provider.name} accepts the credential again`;
    case "poll_failed":
      return `${name}: usage check failed${status}${detail}`;
  }

  if (!meter) return `${name}: usage limit changed`;
  const reset = resetSuffix(meter, event.occurredAt);
  // Window meters ("Weekly") read as limits; named meters ("Key limit", "Budget (month)") as is.
  const label =
    meter.unit === "percent" && !meter.label.toLowerCase().endsWith("limit")
      ? `${meter.label} limit`
      : meter.label;
  const level = meterLevel(meter);
  const balance = meterFraction(meter) === undefined;

  if (event.kind === "limit_reset") {
    return `${name}: ${label} ${balance ? "recovered" : "reset"}${level ? `, now ${level}` : ""}`;
  }
  if (event.kind === "limit_exhausted") {
    return `${name}: ${label} ${balance ? "exhausted" : "reached"}${reset}`;
  }
  return `${name}: ${label} ${balance ? "down to" : "at"} ${level ?? "threshold"}${reset}`;
}

/** How long limit events are kept. */
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Delete limit events older than 30 days; returns how many. */
export async function pruneLimitEvents(db: Database, now = Date.now()): Promise<number> {
  const deleted = await db
    .delete(limitEvents)
    .where(lt(limitEvents.occurredAt, new Date(now - EVENT_RETENTION_MS)))
    .returning({ id: limitEvents.id });
  return deleted.length;
}
