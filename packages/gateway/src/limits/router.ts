import { TRPCError } from "@trpc/server";
import { credentialPreview } from "contracts/gateway/provider";
import { credentialBudgetSchema, limitEventKindSchema, meterSchema } from "contracts/limits/meters";
import { limitSettingsSchema } from "contracts/limits/settings";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { credentialLimits, limitEvents, workspaceCredentials } from "../db/schema/gateway";
import { credentialDisplayName, limitKeySecretName } from "../gateway/credentials";
import { listWorkspaceProviders } from "../gateway/providers";
import { invalidate } from "platform/live/invalidations";
import { workspaceProviderSecretNamespace } from "platform/secrets/namespaces";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { writeWorkspaceSettings } from "platform/workspaces/settings";
import { gatewayConfig } from "../deps";
import { limitAdapter } from "./adapters";
import { claimRefresh, pollAndRecord, RefreshRejected } from "./poll";
import { loadSnapshotTarget, refreshBudget, updateSnapshot } from "./store";
const DEFAULT_EVENT_LIMIT = 50;
const MAX_EVENT_LIMIT = 200;
const MAX_LIMIT_KEY_LENGTH = 4096;

const pollErrorSchema = z.object({
  message: z.string(),
  status: z.number().optional(),
  /** Epoch ms. */
  at: z.number(),
});

const credentialLimitsSchema = z.object({
  credential: z.string(),
  provider: z.string(),
  providerName: z.string(),
  credentialName: z.string(),
  enabled: z.boolean(),
  plan: z.string().optional(),
  /** Includes the metered `budget` meter when a budget is set. */
  meters: z.array(meterSchema),
  /** The adapter can poll: the owner may refresh. */
  pollable: z.boolean(),
  /** Epoch ms. */
  polledAt: z.number().optional(),
  /** Epoch ms. */
  nextPollAt: z.number().optional(),
  pollError: pollErrorSchema.optional(),
  budget: credentialBudgetSchema.optional(),
  /** Adapter-declared extra key; `preview` is present when one is set. */
  limitKey: z
    .object({ label: z.string(), description: z.string(), preview: z.string().optional() })
    .optional(),
});

const eventCursorSchema = z.object({
  /** Epoch ms. */
  occurredAt: z.number(),
  id: z.string(),
});

const limitEventViewSchema = z.object({
  id: z.string(),
  kind: limitEventKindSchema,
  provider: z.string(),
  credential: z.string().optional(),
  credentialName: z.string(),
  meter: meterSchema.optional(),
  previous: meterSchema.optional(),
  threshold: z.number().optional(),
  message: z.string(),
  /** Epoch ms. */
  occurredAt: z.number(),
});

const credentialInput = z.object({ credential: z.string().min(1).max(64) });

/**
 * Usage limits of the workspace's pooled credentials (`gateway.limits.*`). Owner only: limits,
 * budgets and limit keys belong to the credentials the owner manages. Notification delivery of
 * limit events is T10.4; this router reads, configures and refreshes.
 */
export const limitsRouter = router({
  /**
   * Usage limits of every pooled credential of the workspace's providers, in provider order, then
   * creation order. Meters past `resetsAt` are returned as stored; clients show them as reset.
   */
  list: ownedWorkspaceProcedure.output(z.array(credentialLimitsSchema)).query(async ({ ctx }) => {
    const [providers, rows] = await Promise.all([
      listWorkspaceProviders(ctx.db, ctx.workspace.id),
      ctx.db
        .select({ credential: workspaceCredentials, limits: credentialLimits })
        .from(workspaceCredentials)
        .leftJoin(credentialLimits, eq(credentialLimits.credentialId, workspaceCredentials.id))
        .where(eq(workspaceCredentials.workspaceId, ctx.workspace.id))
        .orderBy(asc(workspaceCredentials.createdAt), asc(workspaceCredentials.id)),
    ]);

    return providers.flatMap(({ snapshot }) => {
      const adapter = limitAdapter(snapshot);
      const pollable = adapter?.poll !== undefined;
      return rows
        .filter(({ credential }) => credential.provider === snapshot.slug)
        .map(({ credential, limits }) => ({
          credential: credential.id,
          provider: snapshot.slug,
          providerName: snapshot.name,
          credentialName: credentialDisplayName(credential),
          enabled: credential.enabled,
          ...(limits?.plan ? { plan: limits.plan } : {}),
          meters: limits?.meters ?? [],
          pollable,
          ...(limits?.polledAt ? { polledAt: limits.polledAt.getTime() } : {}),
          ...(pollable && limits?.nextPollAt ? { nextPollAt: limits.nextPollAt.getTime() } : {}),
          ...(limits?.pollError ? { pollError: limits.pollError } : {}),
          ...(credential.budget ? { budget: credential.budget } : {}),
          ...(adapter?.limitKey
            ? {
                limitKey: {
                  ...adapter.limitKey,
                  ...(credential.limitKeyPreview ? { preview: credential.limitKeyPreview } : {}),
                },
              }
            : {}),
        }));
    });
  }),

  /** Workspace alert thresholds (defaults: warn 80 %, critical 95 %, low balance $5). */
  settings: ownedWorkspaceProcedure.output(limitSettingsSchema).query(({ ctx }) => {
    return ctx.workspace.settings.limits;
  }),

  /** Replace the alert thresholds; requires 0 < warn < critical ≤ 100 and lowBalance ≥ 0. */
  setSettings: ownedWorkspaceProcedure
    .input(z.object({ settings: limitSettingsSchema }))
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      await writeWorkspaceSettings(ctx.db, ctx.workspace.id, { limits: input.settings });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [limitsKey(ctx.workspace.id)]);
      return null;
    }),

  /**
   * Set (or with `null` clear) a credential's metered budget: USD per UTC day, ISO week, or
   * month, metered from Radium's own completions. The meter is recomputed immediately.
   */
  setBudget: ownedWorkspaceProcedure
    .input(credentialInput.extend({ budget: credentialBudgetSchema.nullable() }))
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(workspaceCredentials)
          .set({ budget: input.budget })
          .where(
            and(
              eq(workspaceCredentials.id, input.credential),
              eq(workspaceCredentials.workspaceId, ctx.workspace.id),
            ),
          )
          .returning({ id: workspaceCredentials.id });
        if (!updated) throw credentialNotFound();
        await refreshBudget(tx, updated.id, Date.now(), ctx.notifyBestEffort ?? undefined);
      });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [limitsKey(ctx.workspace.id)]);
      return null;
    }),

  /**
   * Store (or with `null` remove) the adapter-declared limit key of a credential (OpenRouter
   * management key), kept in Secret Store and used only for limit reads. The next scheduled poll
   * picks it up immediately.
   */
  setLimitKey: ownedWorkspaceProcedure
    .input(
      credentialInput.extend({
        key: z
          .string()
          .trim()
          .min(1, "The limit key is required.")
          .max(MAX_LIMIT_KEY_LENGTH)
          .nullable(),
      }),
    )
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const now = Date.now();
        const target = await loadSnapshotTarget(tx, input.credential, now);
        if (!target || target.credential.workspaceId !== ctx.workspace.id) {
          throw credentialNotFound();
        }
        const { credential, adapter } = target;
        if (!adapter?.limitKey) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This provider has no separate limit key.",
          });
        }

        const namespace = workspaceProviderSecretNamespace(
          credential.workspaceId,
          credential.provider,
        );
        const name = limitKeySecretName(credential.id);
        if (input.key === null) {
          await ctx.secrets.remove(tx, { namespace, name });
          await tx
            .update(workspaceCredentials)
            .set({ limitKeyPreview: null })
            .where(eq(workspaceCredentials.id, credential.id));
          await updateSnapshot(
            tx,
            target,
            { removeMeters: ["openrouter:credits"], fields: {} },
            now,
            ctx.notifyBestEffort ?? undefined,
          );
          return;
        }

        const preview = credentialPreview(input.key);
        await ctx.secrets.put(tx, {
          namespace,
          name,
          value: input.key,
          metadata: {
            kind: "provider",
            provider: credential.provider,
            workspace: credential.workspaceId,
            preview: { [adapter.limitKey.label]: preview },
          },
        });
        await tx
          .update(workspaceCredentials)
          .set({ limitKeyPreview: preview })
          .where(eq(workspaceCredentials.id, credential.id));
        await tx
          .update(credentialLimits)
          .set({ nextPollAt: new Date(now) })
          .where(eq(credentialLimits.credentialId, credential.id));
      });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [limitsKey(ctx.workspace.id)]);
      return null;
    }),

  /**
   * Recent limit events, newest first, keyset-paginated by `(occurredAt, id)`: pass the previous
   * page's `nextCursor` to continue. `limit` defaults to 50, at most 200.
   */
  listEvents: ownedWorkspaceProcedure
    .input(
      z.object({
        limit: z.number().int().min(1).max(MAX_EVENT_LIMIT).default(DEFAULT_EVENT_LIMIT),
        cursor: eventCursorSchema.optional(),
      }),
    )
    .output(
      z.object({ events: z.array(limitEventViewSchema), nextCursor: eventCursorSchema.nullable() }),
    )
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(limitEvents)
        .where(
          and(
            eq(limitEvents.workspaceId, ctx.workspace.id),
            input.cursor
              ? sql`(${limitEvents.occurredAt}, ${limitEvents.id}) < (${new Date(input.cursor.occurredAt)}, ${input.cursor.id})`
              : undefined,
          ),
        )
        .orderBy(desc(limitEvents.occurredAt), desc(limitEvents.id))
        .limit(input.limit + 1);

      const page = rows.slice(0, input.limit);
      const last = page.at(-1);
      return {
        events: page.map((event) => ({
          id: event.id,
          kind: event.kind,
          provider: event.provider,
          ...(event.credentialId ? { credential: event.credentialId } : {}),
          credentialName: event.credentialName,
          ...(event.meter ? { meter: event.meter } : {}),
          ...(event.previous ? { previous: event.previous } : {}),
          ...(event.threshold !== null ? { threshold: event.threshold } : {}),
          message: event.message,
          occurredAt: event.occurredAt.getTime(),
        })),
        nextCursor:
          rows.length > input.limit && last
            ? { occurredAt: last.occurredAt.getTime(), id: last.id }
            : null,
      };
    }),

  /**
   * Poll one credential now. Fails when the provider has no usage endpoint or the credential was
   * polled less than a minute ago. Poll failures are stored as the credential's `pollError`.
   */
  refresh: ownedWorkspaceProcedure
    .input(credentialInput)
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      let target;
      try {
        target = await claimRefresh(
          ctx,
          { workspaceId: ctx.workspace.id, credentialId: input.credential },
          Date.now(),
        );
      } catch (error) {
        if (!(error instanceof RefreshRejected)) throw error;
        throw new TRPCError({ code: refreshCodes[error.reason], message: error.message });
      }
      await pollAndRecord(
        {
          db: ctx.db,
          kv: ctx.kv,
          secrets: ctx.secrets,
          config: gatewayConfig(ctx.env),
          notify: ctx.notifyBestEffort ?? undefined,
        },
        target,
      );
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [limitsKey(ctx.workspace.id)]);
      return null;
    }),
});

const refreshCodes = {
  not_found: "NOT_FOUND",
  no_endpoint: "PRECONDITION_FAILED",
  unreadable: "PRECONDITION_FAILED",
  too_soon: "TOO_MANY_REQUESTS",
} as const;

/** Query key prefix of every `gateway.limits.*` query of one workspace. */
function limitsKey(workspace: string) {
  return { path: ["gateway", "limits"], input: { workspace } };
}

function credentialNotFound() {
  return new TRPCError({ code: "NOT_FOUND", message: "Credential not found." });
}
