import { TRPCError } from "@trpc/server";
import { telemetryDestinationKindSchema } from "contracts/telemetry/telemetry";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { newId } from "platform/db/id";
import { apiKeys } from "platform/db/schema/gateway";
import { telemetryDestinations, type TelemetryDestinationRow } from "platform/db/schema/telemetry";
import type { Transaction } from "platform/jobs/enqueue";
import { invalidate } from "platform/live/invalidations";
import { workspaceTelemetrySecretNamespace } from "platform/secrets/namespaces";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import {
  DESTINATION_HEADERS_SECRET,
  destinationsKey,
  MAX_DESTINATIONS,
  readDestinationHeaders,
  recordDelivery,
  sendToDestination,
} from "./export";
import { buildOtlpExport, parseDestinationEndpoint } from "./otlp";

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const MAX_NAME_LENGTH = 80;

const idSchema = z.string().min(1).max(64);
const destinationInput = z.object({ destination: idSchema });

/** Header map; values are write-only (Secret Store) and never come back. */
const headersSchema = z
  .record(z.string().max(256), z.string().max(8192))
  .refine((headers) => Object.keys(headers).length <= 32, "At most 32 headers.")
  .transform((headers, issues) => {
    const entries = Object.entries(headers).map(([name, value]) => [name.trim(), value] as const);
    for (const [name, value] of entries) {
      if (!HEADER_NAME.test(name)) {
        issues.addIssue({ code: "custom", message: `Invalid header name: ${name || "(empty)"}.` });
        return z.NEVER;
      }
      // The message names the header, never its value.
      if (/[\r\n\0]/.test(value)) {
        issues.addIssue({ code: "custom", message: `Invalid value for header ${name}.` });
        return z.NEVER;
      }
    }
    return Object.fromEntries(entries);
  });

const settingsFields = {
  name: z
    .string()
    .trim()
    .min(1, "Destination name is required.")
    .max(MAX_NAME_LENGTH, "Destination name is too long."),
  endpoint: z
    .string()
    .trim()
    .max(2048)
    .refine(
      (endpoint) => parseDestinationEndpoint(endpoint) !== undefined,
      "Endpoint must be an https URL without credentials (http is allowed for localhost only).",
    ),
  enabled: z.boolean(),
  privacyMode: z.boolean(),
  samplingRate: z
    .number()
    .min(0, "Sampling rate must be between 0 and 1.")
    .max(1, "Sampling rate must be between 0 and 1."),
  includeApiKeys: z.array(idSchema).max(100),
  excludeApiKeys: z.array(idSchema).max(100),
};

const destinationViewSchema = z.object({
  id: z.string(),
  kind: telemetryDestinationKindSchema,
  name: z.string(),
  endpoint: z.string(),
  enabled: z.boolean(),
  privacyMode: z.boolean(),
  samplingRate: z.number(),
  includeApiKeys: z.array(z.string()),
  excludeApiKeys: z.array(z.string()),
  /** Header values are write-only; this only says whether any are stored. */
  hasHeaders: z.boolean(),
  /** Epoch ms. */
  lastDeliveryAt: z.number().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
});

function toView(row: TelemetryDestinationRow): z.infer<typeof destinationViewSchema> {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    endpoint: row.endpoint,
    enabled: row.enabled,
    privacyMode: row.privacyMode,
    samplingRate: row.samplingRate,
    includeApiKeys: row.includeApiKeys,
    excludeApiKeys: row.excludeApiKeys,
    hasHeaders: row.hasHeaders,
    lastDeliveryAt: row.lastDeliveryAt?.getTime() ?? null,
    lastError: row.lastError,
    createdAt: row.createdAt.getTime(),
  };
}

/** Deduplicated key filters, every id a key of this workspace (revoked keys included). */
async function validateKeyFilters(
  tx: Transaction,
  workspaceId: string,
  filters: { includeApiKeys: string[]; excludeApiKeys: string[] },
) {
  const includeApiKeys = [...new Set(filters.includeApiKeys)];
  const excludeApiKeys = [...new Set(filters.excludeApiKeys)];
  const ids = [...new Set([...includeApiKeys, ...excludeApiKeys])];
  if (ids.length > 0) {
    const found = await tx
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(and(eq(apiKeys.workspaceId, workspaceId), inArray(apiKeys.id, ids)));
    if (found.length !== ids.length) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown API key." });
    }
  }
  return { includeApiKeys, excludeApiKeys };
}

async function requireDestination(tx: Transaction, workspaceId: string, id: string) {
  const [row] = await tx
    .select()
    .from(telemetryDestinations)
    .where(
      and(eq(telemetryDestinations.id, id), eq(telemetryDestinations.workspaceId, workspaceId)),
    )
    .for("update");
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Destination not found." });
  return row;
}

/**
 * Owner-managed export destinations, mounted as `telemetry.destinations`
 * (docs/deprecated/Radium_Gateway/Telemetry.md "Export"). Header values go to Secret Store
 * (`workspace:{ws}:telemetry:{destination}`, name `headers`) in the same transaction and never
 * come back; rows keep `has_headers`.
 */
export const telemetryDestinationsRouter = router({
  /** The workspace's destinations, oldest first. */
  list: ownedWorkspaceProcedure.output(z.array(destinationViewSchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(telemetryDestinations)
      .where(eq(telemetryDestinations.workspaceId, ctx.workspace.id))
      .orderBy(asc(telemetryDestinations.createdAt), asc(telemetryDestinations.id))
      .limit(MAX_DESTINATIONS);
    return rows.map(toView);
  }),

  /**
   * Add a destination (at most 20 per workspace). New destinations are enabled, metadata-only
   * and unsampled unless set otherwise.
   */
  create: ownedWorkspaceProcedure
    .input(
      z.object({
        kind: telemetryDestinationKindSchema,
        name: settingsFields.name,
        endpoint: settingsFields.endpoint,
        headers: headersSchema.optional(),
        enabled: settingsFields.enabled.default(true),
        privacyMode: settingsFields.privacyMode.default(true),
        samplingRate: settingsFields.samplingRate.default(1),
        includeApiKeys: settingsFields.includeApiKeys.default([]),
        excludeApiKeys: settingsFields.excludeApiKeys.default([]),
      }),
    )
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const workspaceId = ctx.workspace.id;
      const headers = input.headers ?? {};
      const hasHeaders = Object.keys(headers).length > 0;
      const id = await ctx.db.transaction(async (tx) => {
        // Serializes creates of one workspace so the cap holds under concurrency.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`telemetry-destinations:${workspaceId}`}, 0))`,
        );
        const [{ count } = { count: 0 }] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(telemetryDestinations)
          .where(eq(telemetryDestinations.workspaceId, workspaceId));
        if (count >= MAX_DESTINATIONS) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `A workspace can have at most ${MAX_DESTINATIONS} export destinations.`,
          });
        }
        const filters = await validateKeyFilters(tx, workspaceId, input);
        const id = newId();
        await tx.insert(telemetryDestinations).values({
          id,
          workspaceId,
          kind: input.kind,
          name: input.name,
          endpoint: input.endpoint,
          hasHeaders,
          enabled: input.enabled,
          privacyMode: input.privacyMode,
          samplingRate: input.samplingRate,
          ...filters,
        });
        if (hasHeaders) {
          await ctx.secrets.put(tx, {
            namespace: workspaceTelemetrySecretNamespace(workspaceId, id),
            name: DESTINATION_HEADERS_SECRET,
            value: JSON.stringify(headers),
          });
        }
        return id;
      });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [destinationsKey(workspaceId)]);
      return { id };
    }),

  /**
   * Change a destination. Omitted fields keep their value; `headers` omitted keeps the stored
   * headers, `{}` removes them, and any other map replaces them.
   */
  update: ownedWorkspaceProcedure
    .input(
      destinationInput.extend({
        name: settingsFields.name.optional(),
        endpoint: settingsFields.endpoint.optional(),
        headers: headersSchema.optional(),
        enabled: settingsFields.enabled.optional(),
        privacyMode: settingsFields.privacyMode.optional(),
        samplingRate: settingsFields.samplingRate.optional(),
        includeApiKeys: settingsFields.includeApiKeys.optional(),
        excludeApiKeys: settingsFields.excludeApiKeys.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspaceId = ctx.workspace.id;
      await ctx.db.transaction(async (tx) => {
        const row = await requireDestination(tx, workspaceId, input.destination);
        const filters = await validateKeyFilters(tx, workspaceId, {
          includeApiKeys: input.includeApiKeys ?? row.includeApiKeys,
          excludeApiKeys: input.excludeApiKeys ?? row.excludeApiKeys,
        });
        let hasHeaders = row.hasHeaders;
        if (input.headers !== undefined) {
          const ref = {
            namespace: workspaceTelemetrySecretNamespace(workspaceId, row.id),
            name: DESTINATION_HEADERS_SECRET,
          };
          hasHeaders = Object.keys(input.headers).length > 0;
          if (hasHeaders) {
            await ctx.secrets.put(tx, { ...ref, value: JSON.stringify(input.headers) });
          } else {
            await ctx.secrets.remove(tx, ref);
          }
        }
        await tx
          .update(telemetryDestinations)
          .set({
            name: input.name,
            endpoint: input.endpoint,
            enabled: input.enabled,
            privacyMode: input.privacyMode,
            samplingRate: input.samplingRate,
            ...filters,
            hasHeaders,
          })
          .where(eq(telemetryDestinations.id, row.id));
      });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [destinationsKey(workspaceId)]);
    }),

  /** Delete a destination and its stored headers. */
  delete: ownedWorkspaceProcedure.input(destinationInput).mutation(async ({ ctx, input }) => {
    const workspaceId = ctx.workspace.id;
    await ctx.db.transaction(async (tx) => {
      const row = await requireDestination(tx, workspaceId, input.destination);
      await ctx.secrets.remove(tx, {
        namespace: workspaceTelemetrySecretNamespace(workspaceId, row.id),
        name: DESTINATION_HEADERS_SECRET,
      });
      await tx.delete(telemetryDestinations).where(eq(telemetryDestinations.id, row.id));
    });
    await invalidate(ctx.kv, [ctx.workspace.ownerId], [destinationsKey(workspaceId)]);
  }),

  /**
   * Send a synthetic metadata-only span to a destination (enabled or not) with its stored
   * headers, record the outcome on it, and report it.
   */
  test: ownedWorkspaceProcedure
    .input(destinationInput)
    .output(
      z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true) }),
        z.object({ ok: z.literal(false), error: z.string() }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      const workspaceId = ctx.workspace.id;
      const [row] = await ctx.db
        .select()
        .from(telemetryDestinations)
        .where(
          and(
            eq(telemetryDestinations.id, input.destination),
            eq(telemetryDestinations.workspaceId, workspaceId),
          ),
        )
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Destination not found." });

      const now = Date.now();
      const payload = await buildOtlpExport(
        {
          request: {
            requestId: `radium-test-${now}`,
            source: "gateway",
            model: "radium/test",
            provider: "radium",
            stream: false,
            status: "ok",
            startedAt: now - 250,
            endedAt: now,
            durationMs: 250,
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            attempts: [],
            lineage: { kind: "root" },
          },
        },
        { privacyMode: true },
      );
      const result = await sendToDestination(
        {
          id: row.id,
          kind: row.kind,
          endpoint: row.endpoint,
          headers: row.hasHeaders ? await readDestinationHeaders(ctx, workspaceId, row.id) : {},
        },
        payload,
      );
      await recordDelivery(
        ctx,
        { id: row.id, ownerId: ctx.workspace.ownerId, workspaceId },
        result,
      );
      return result;
    }),
});
