import type { TelemetryAttempt, TelemetryDestinationKind } from "contracts/telemetry/telemetry";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { visibleIn } from "chatroom/chats/access";
import { chats } from "platform/db/schema/chats";
import {
  telemetryDestinations,
  telemetryRequests,
  telemetrySessions,
} from "../db/schema/telemetry";
import { workspaces } from "platform/db/schema/workspaces";
import { defineJobType } from "platform/jobs/registry";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { workspaceTelemetrySecretNamespace } from "platform/secrets/namespaces";
import type { SecretStore } from "platform/secrets/store";
import type { DecomposedRequest } from "./decompose";
import {
  buildOtlpExport,
  deliveryUrl,
  isSampled,
  type ExportTraceServiceRequest,
  type OtlpBundle,
} from "./otlp";

/** Job delivering one captured request's metadata to the workspace's privacy-mode destinations. */
export const DELIVER_TELEMETRY_JOB = "telemetry:deliver";

/** Secret name of a destination's header map inside its Secret Store namespace. */
export const DESTINATION_HEADERS_SECRET = "headers";
export const MAX_DESTINATIONS = 20;
const DELIVERY_TIMEOUT_MS = 10_000;
/** Repeated successes rewrite the destination row at most this often. */
const DELIVERY_RECORD_INTERVAL_MS = 10_000;
/** Longest history a content export carries; older messages are left out. */
const CONTENT_EXPORT_MESSAGES = 100;

/** Owner query keys of the destination list. */
export function destinationsKey(workspace: string) {
  return { path: ["telemetry", "destinations"], input: { workspace } };
}

/** One destination to POST to, with its decrypted headers (never logged, never returned). */
export type DeliveryTarget = {
  id: string;
  kind: TelemetryDestinationKind;
  endpoint: string;
  headers: Record<string, string>;
};

/** What one delivery needs from its host: the database, Valkey and the Secret Store. */
export type DeliveryDeps = { db: Database; kv: Kv; secrets: SecretStore };

export type SendResult = { ok: true } | { ok: false; error: string };

/** POST one payload. Failures become results; header values never appear in error text. */
export async function sendToDestination(
  target: DeliveryTarget,
  payload: ExportTraceServiceRequest,
): Promise<SendResult> {
  const signal = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
  try {
    const response = await fetch(deliveryUrl(target.kind, target.endpoint), {
      method: "POST",
      headers: { "content-type": "application/json", ...target.headers },
      body: JSON.stringify(payload),
      // A redirect would forward the payload (and its headers) to an unvalidated host.
      redirect: "manual",
      signal,
    });
    await response.body?.cancel();
    if (response.status >= 200 && response.status < 300) return { ok: true };
    return { ok: false, error: `HTTP ${response.status}` };
  } catch {
    return { ok: false, error: signal.aborted ? "Delivery timed out." : "Delivery failed." };
  }
}

/** The stored header map of a destination; `{}` when none or unreadable. */
export async function readDestinationHeaders(
  deps: { db: Database; secrets: SecretStore },
  workspaceId: string,
  destinationId: string,
): Promise<Record<string, string>> {
  try {
    const stored = await deps.secrets.get(deps.db, {
      namespace: workspaceTelemetrySecretNamespace(workspaceId, destinationId),
      name: DESTINATION_HEADERS_SECRET,
    });
    if (!stored.ok) return {};
    const parsed = z.record(z.string(), z.string()).safeParse(JSON.parse(stored.value));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/**
 * Record a delivery outcome in one statement. Repeated successes are throttled so a busy Gateway
 * does not rewrite one row per request; any change of error state is written at once. Tells the
 * owner's list to refetch when the row changed.
 */
export async function recordDelivery(
  deps: { db: Database; kv: Kv },
  destination: { id: string; ownerId: string; workspaceId: string },
  result: SendResult,
): Promise<void> {
  const changed = result.ok
    ? await deps.db.execute(sql`
        update telemetry_destinations set last_delivery_at = now(), last_error = null
        where id = ${destination.id} and (
          last_error is not null or last_delivery_at is null
          or last_delivery_at < now() - make_interval(secs => ${DELIVERY_RECORD_INTERVAL_MS / 1000})
        )
        returning id
      `)
    : await deps.db.execute(sql`
        update telemetry_destinations set last_error = ${result.error}
        where id = ${destination.id} and last_error is distinct from ${result.error}
        returning id
      `);
  if (changed.length > 0) {
    await invalidate(deps.kv, [destination.ownerId], [destinationsKey(destination.workspaceId)]);
  }
}

type DeliveryPlan = {
  ownerId: string;
  workspaceId: string;
  bundle: OtlpBundle;
  recordsInputs: boolean;
  recordsOutputs: boolean;
  targets: DeliveryTarget[];
};

/**
 * Load a captured request with its export metadata and the destinations of one privacy mode
 * that accept it. `null` for a missing request, a request whose chat the owner cannot see (the
 * owner reads' visibility rule), or when no destination accepts it. Include/exclude and sampling
 * run before any header secret is decrypted.
 */
async function loadDeliveryPlan(
  deps: { db: Database; secrets: SecretStore },
  requestRowId: string,
  privacyMode: boolean,
): Promise<DeliveryPlan | null> {
  const { db } = deps;
  const [row] = await db
    .select({
      request: telemetryRequests,
      ownerId: workspaces.ownerId,
      sessionKey: telemetrySessions.key,
    })
    .from(telemetryRequests)
    .innerJoin(workspaces, eq(workspaces.id, telemetryRequests.workspaceId))
    .leftJoin(telemetrySessions, eq(telemetrySessions.id, telemetryRequests.sessionId))
    .where(eq(telemetryRequests.id, requestRowId))
    .limit(1);
  if (!row) return null;
  const { request, ownerId } = row;

  if (request.chatId !== null) {
    const [visible] = await db
      .select({ id: chats.id })
      .from(chats)
      .where(and(eq(chats.id, request.chatId), visibleIn(request.workspaceId, ownerId)))
      .limit(1);
    if (!visible) return null;
  }

  const candidates = await db
    .select({
      id: telemetryDestinations.id,
      kind: telemetryDestinations.kind,
      endpoint: telemetryDestinations.endpoint,
      hasHeaders: telemetryDestinations.hasHeaders,
      samplingRate: telemetryDestinations.samplingRate,
      includeApiKeys: telemetryDestinations.includeApiKeys,
      excludeApiKeys: telemetryDestinations.excludeApiKeys,
    })
    .from(telemetryDestinations)
    .where(
      and(
        eq(telemetryDestinations.workspaceId, request.workspaceId),
        eq(telemetryDestinations.enabled, true),
        eq(telemetryDestinations.privacyMode, privacyMode),
      ),
    )
    .limit(MAX_DESTINATIONS);

  const samplingKey = row.sessionKey ?? request.requestId;
  const accepted = [];
  for (const destination of candidates) {
    const key = request.apiKeyId;
    // Exclude wins over include; an include list admits only its keys.
    if (key && destination.excludeApiKeys.includes(key)) continue;
    if (
      destination.includeApiKeys.length > 0 &&
      (!key || !destination.includeApiKeys.includes(key))
    ) {
      continue;
    }
    if (!(await isSampled(samplingKey, destination.samplingRate))) continue;
    accepted.push(destination);
  }
  if (accepted.length === 0) return null;

  const targets = await Promise.all(
    accepted.map(async (destination) => ({
      id: destination.id,
      kind: destination.kind,
      endpoint: destination.endpoint,
      headers: destination.hasHeaders
        ? await readDestinationHeaders(deps, request.workspaceId, destination.id)
        : {},
    })),
  );

  const optional = <T>(value: T | null) => value ?? undefined;
  const usage = {
    inputTokens: optional(request.inputTokens),
    outputTokens: optional(request.outputTokens),
    totalTokens: optional(request.totalTokens),
    reasoningTokens: optional(request.reasoningTokens),
    cacheReadTokens: optional(request.cacheReadTokens),
    cacheWriteTokens: optional(request.cacheWriteTokens),
    cacheWrite1hTokens: optional(request.cacheWrite1hTokens),
  };
  return {
    ownerId,
    workspaceId: request.workspaceId,
    recordsInputs: request.recordsInputs,
    recordsOutputs: request.recordsOutputs,
    targets,
    bundle: {
      sessionKey: optional(row.sessionKey),
      request: {
        requestId: request.requestId,
        source: request.source,
        model: request.model,
        provider: optional(request.provider),
        stream: request.stream,
        status: request.status,
        startedAt: request.startedAt.getTime(),
        endedAt: request.endedAt.getTime(),
        durationMs: request.durationMs,
        ttftMs: optional(request.ttftMs),
        generationMs: optional(request.generationMs),
        finishReason: optional(request.finishReason),
        usage,
        providerGenerationId: optional(request.providerGenerationId),
        requestedServiceTier: optional(request.requestedServiceTier),
        servedServiceTier: optional(request.servedServiceTier),
        estimatedCost: optional(request.estimatedCost),
        reportedCost: optional(request.reportedCost),
        upstreamInferenceCost: optional(request.upstreamInferenceCost),
        attempts: request.attempts,
        lineage: { kind: request.lineageKind },
        changes: optional(request.changes),
      },
    },
  };
}

async function deliverPlan(deps: DeliveryDeps, plan: DeliveryPlan, privacyMode: boolean) {
  const payload = await buildOtlpExport(plan.bundle, { privacyMode });
  await Promise.all(
    plan.targets.map(async (target) => {
      const result = await sendToDestination(target, payload);
      await recordDelivery(
        deps,
        { id: target.id, ownerId: plan.ownerId, workspaceId: plan.workspaceId },
        result,
      ).catch(() => console.error("[telemetry] recording a delivery failed"));
    }),
  );
}

/**
 * Metadata export of one captured request (privacy-mode destinations). Built from the stored row
 * only: stored content is sealed to the owner key and the server cannot open it. Idempotent in
 * effect: a retried run sends an identical payload (span ids derive from the request).
 */
export async function deliverMetadata(deps: DeliveryDeps, requestRowId: string): Promise<void> {
  const plan = await loadDeliveryPlan(deps, requestRowId, true);
  if (plan) await deliverPlan(deps, plan, true);
}

/** What the capturing request still holds in memory and may send to content destinations. */
export type CapturedContent = {
  parts: DecomposedRequest;
  output?: unknown;
  error?: { message: string; status?: number };
  attempts: TelemetryAttempt[];
};

/**
 * Content export from the capturing request's memory to destinations with privacy mode off,
 * after its row is written. Each direction is sent only when the request recorded it; plaintext
 * is never persisted or queued, so a crash or a slow destination loses it (best effort).
 */
export async function deliverContent(
  deps: DeliveryDeps,
  requestRowId: string,
  content: CapturedContent,
): Promise<void> {
  const plan = await loadDeliveryPlan(deps, requestRowId, false);
  if (!plan) return;
  const { recordsInputs, recordsOutputs } = plan;
  if (!recordsInputs && !recordsOutputs) {
    await deliverPlan(deps, plan, true);
    return;
  }
  plan.bundle = {
    ...plan.bundle,
    request: { ...plan.bundle.request, error: content.error, attempts: content.attempts },
    ...(recordsInputs
      ? {
          params: content.parts.params,
          system: content.parts.system,
          tools: content.parts.tools,
          messages: content.parts.chain.slice(-CONTENT_EXPORT_MESSAGES),
        }
      : {}),
    ...(recordsOutputs && content.output !== undefined ? { output: content.output } : {}),
  };
  await deliverPlan(deps, plan, false);
}

/** Payload of {@link DELIVER_TELEMETRY_JOB}: the stored request row to export. */
export const deliverTelemetryPayloadSchema = z.object({ request: z.string() });

// Producer-side registration: ingest enqueues this type in its transaction, so the schema
// must exist wherever the ingest module is imported; the host completes it with the handler.
defineJobType(DELIVER_TELEMETRY_JOB, deliverTelemetryPayloadSchema);

/**
 * The `telemetry:deliver` handler, bound by the host to its process services (the registration
 * lives in the host's `jobs/handlers.ts`, as the other extracted packages' handlers do).
 */
export function createDeliverTelemetryHandler(getDeps: () => Promise<DeliveryDeps>) {
  return async (payload: z.output<typeof deliverTelemetryPayloadSchema>) => {
    await deliverMetadata(await getDeps(), payload.request);
  };
}
