import { TRPCError } from "@trpc/server";
import {
  MAX_TELEMETRY_MESSAGE_PAGE,
  MAX_TELEMETRY_PAGE_SIZE,
  MAX_TELEMETRY_SESSION_WINDOW,
  telemetryBlobSchema,
  telemetryBranchLaneSchema,
  telemetryChangeSchema,
  telemetryCursorSchema,
  telemetryNodeSchema,
  telemetryRequestDetailSchema,
  telemetryRequestRowSchema,
  telemetrySessionRowSchema,
  telemetrySummarySchema,
  telemetryToolChangeSchema,
} from "contracts/telemetry/reads";
import {
  MAX_TELEMETRY_RETENTION_DAYS,
  type TelemetrySettings,
  telemetrySettingsSchema,
} from "contracts/telemetry/settings";
import { telemetryRequestStatusSchema } from "contracts/telemetry/telemetry";
import { z } from "zod";

import { invalidate } from "platform/live/invalidations";
import { wakeJobRunners } from "platform/jobs/enqueue";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { writeWorkspaceSettings } from "platform/workspaces/settings";
import { telemetryDestinationsRouter } from "./destinations-router";
import {
  getRequest,
  getRequestMessages,
  getSession,
  getSummary,
  listRequests,
  listSessions,
  type TelemetryScope,
} from "./reads";
import { deleteRequest, deleteSession } from "./retention";

const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_SESSION_PAGE_SIZE = 20;
const DEFAULT_MESSAGE_PAGE = 20;
const DEFAULT_SESSION_WINDOW = 300;

const idSchema = z.string().min(1).max(64);

/** Query key of `telemetry.settings` for one workspace. */
function settingsKey(workspace: string) {
  return { path: ["telemetry", "settings"], input: { workspace } };
}

/** Every telemetry read of one workspace (lists, details, summary). */
function readsKey(workspace: string) {
  return { path: ["telemetry"], input: { workspace } };
}

const pageOf = <Row extends z.ZodType>(row: Row) =>
  z.object({ page: z.array(row), continueCursor: telemetryCursorSchema.nullable() });

const noticeBlob = telemetryBlobSchema.nullable();

const requestOutput = z.object({
  request: telemetryRequestDetailSchema,
  session: z
    .object({ id: z.string(), key: z.string(), parentKey: z.string().optional() })
    .nullable(),
  related: z
    .object({
      id: z.string(),
      startedAt: z.number(),
      model: z.string(),
      status: telemetryRequestStatusSchema,
    })
    .nullable(),
  /** Messages deeper than this depth are new in this request. */
  prefixDepth: z.number(),
  system: noticeBlob,
  params: noticeBlob,
  headers: noticeBlob,
  tools: z.array(telemetryBlobSchema),
  output: telemetryNodeSchema.nullable(),
  changes: z
    .object({
      /** Row id of the previous request in the session. */
      previous: z.string(),
      model: z.object({ from: z.string(), to: z.string() }).optional(),
      system: telemetryChangeSchema.optional(),
      params: telemetryChangeSchema.optional(),
      tools: telemetryToolChangeSchema.optional(),
    })
    .nullable(),
});

const messagesOutput = z.object({
  nodes: z.array(telemetryNodeSchema.extend({ isNew: z.boolean() })),
  prefixDepth: z.number(),
  total: z.number(),
  more: z.boolean(),
  nextCursor: z.string().optional(),
});

const sessionOutput = z.object({
  session: z.object({
    id: z.string(),
    key: z.string(),
    parentKey: z.string().optional(),
    chatId: z.string().optional(),
    startedAt: z.number(),
  }),
  parentSession: z.object({ id: z.string(), key: z.string() }).nullable(),
  children: z.array(z.object({ id: z.string(), key: z.string() })),
  requests: z.array(
    telemetryRequestRowSchema.extend({ prefixDepth: z.number(), newMessages: z.number() }),
  ),
  lanes: z.array(telemetryBranchLaneSchema),
  truncated: z.boolean(),
});

function scopeOf(workspace: { id: string; ownerId: string }): TelemetryScope {
  return { id: workspace.id, ownerId: workspace.ownerId };
}

/**
 * Owner-only Gateway telemetry, mounted as `telemetry`. Requests and sessions attributed to a chat
 * the owner cannot see (another member's personal chat, an unlisted shared chat) are
 * indistinguishable from missing ones: `NOT_FOUND`, absent from lists and from the summary.
 * Content stays sealed to the owner key; the browser opens it.
 */
export const telemetryRouter = router({
  destinations: telemetryDestinationsRouter,

  /** Capture settings. Capture is opt-in; content recording is opt-in per direction. */
  settings: ownedWorkspaceProcedure.output(telemetrySettingsSchema).query(({ ctx }) => {
    return ctx.workspace.settings.telemetry;
  }),

  /**
   * Configure capture. Disabling capture also clears the content flags so re-enabling never
   * silently resumes recording prompts. `retentionDays` is 1..3650, `null` clears it (keep until
   * deleted) and omitting it keeps the stored value; omitting `recordChatroomContent` likewise
   * keeps the stored switch (disabling capture still clears it).
   */
  setSettings: ownedWorkspaceProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        recordInputs: z.boolean(),
        recordOutputs: z.boolean(),
        recordChatroomContent: z.boolean().optional(),
        retentionDays: z.number().int().min(1).max(MAX_TELEMETRY_RETENTION_DAYS).nullish(),
      }),
    )
    .output(telemetrySettingsSchema)
    .mutation(async ({ ctx, input }) => {
      const retentionDays =
        input.retentionDays === undefined
          ? ctx.workspace.settings.telemetry.retentionDays
          : (input.retentionDays ?? undefined);
      const telemetry: TelemetrySettings = {
        enabled: input.enabled,
        recordInputs: input.enabled && input.recordInputs,
        recordOutputs: input.enabled && input.recordOutputs,
        recordChatroomContent:
          input.enabled &&
          (input.recordChatroomContent ??
            ctx.workspace.settings.telemetry.recordChatroomContent ??
            false),
        ...(retentionDays !== undefined ? { retentionDays } : {}),
      };
      await writeWorkspaceSettings(ctx.db, ctx.workspace.id, { telemetry });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [settingsKey(ctx.workspace.id)]);
      return telemetry;
    }),

  /**
   * Newest-first requests, optionally of one session, status or requested model. Keyset
   * pagination on `(startedAt, id)`: pass the previous page's `continueCursor`. Pages are full:
   * requests of chats the owner cannot see are filtered in SQL.
   */
  listRequests: ownedWorkspaceProcedure
    .input(
      z.object({
        session: idSchema.optional(),
        status: telemetryRequestStatusSchema.optional(),
        model: z.string().min(1).max(256).optional(),
        limit: z.number().int().min(1).max(MAX_TELEMETRY_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
        cursor: telemetryCursorSchema.nullish(),
      }),
    )
    .output(pageOf(telemetryRequestRowSchema))
    .query(({ ctx, input }) =>
      listRequests(ctx.db, scopeOf(ctx.workspace), {
        session: input.session,
        status: input.status,
        model: input.model,
        limit: input.limit,
        cursor: input.cursor ?? undefined,
      }),
    ),

  /**
   * One request with its configuration blobs, tools, output and the differences from the
   * previous request in its session resolved to before/after blobs.
   */
  getRequest: ownedWorkspaceProcedure
    .input(z.object({ request: idSchema }))
    .output(requestOutput)
    .query(({ ctx, input }) => getRequest(ctx.db, scopeOf(ctx.workspace), input.request)),

  /**
   * The request's input chain, newest page first, each page oldest-first. Pass the returned
   * `nextCursor` to read older messages; a cursor off this request's own chain is rejected.
   */
  getRequestMessages: ownedWorkspaceProcedure
    .input(
      z.object({
        request: idSchema,
        cursor: idSchema.optional(),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_TELEMETRY_MESSAGE_PAGE)
          .default(DEFAULT_MESSAGE_PAGE),
      }),
    )
    .output(messagesOutput)
    .query(({ ctx, input }) =>
      getRequestMessages(ctx.db, scopeOf(ctx.workspace), {
        request: input.request,
        cursor: input.cursor,
        limit: input.limit,
      }),
    ),

  /** Newest-first sessions with their latest request time and a request count capped at 100. */
  listSessions: ownedWorkspaceProcedure
    .input(
      z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_TELEMETRY_PAGE_SIZE)
          .default(DEFAULT_SESSION_PAGE_SIZE),
        cursor: telemetryCursorSchema.nullish(),
      }),
    )
    .output(pageOf(telemetrySessionRowSchema))
    .query(({ ctx, input }) =>
      listSessions(ctx.db, scopeOf(ctx.workspace), {
        limit: input.limit,
        cursor: input.cursor ?? undefined,
      }),
    ),

  /** A session's chronological timeline and branch lanes over its newest `limit` requests. */
  getSession: ownedWorkspaceProcedure
    .input(
      z.object({
        session: idSchema,
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_TELEMETRY_SESSION_WINDOW)
          .default(DEFAULT_SESSION_WINDOW),
      }),
    )
    .output(sessionOutput)
    .query(({ ctx, input }) =>
      getSession(ctx.db, scopeOf(ctx.workspace), { session: input.session, limit: input.limit }),
    ),

  /**
   * Aggregates of the requests since `since` (epoch ms): counts, error rate, tokens, median and
   * 95th percentile duration and time to first token, and the busiest models. Visible requests
   * only.
   */
  getSummary: ownedWorkspaceProcedure
    .input(z.object({ since: z.number().int().min(0) }))
    .output(telemetrySummarySchema)
    .query(({ ctx, input }) => getSummary(ctx.db, scopeOf(ctx.workspace), input.since)),

  /** Deletes one request; its unreferenced blobs and nodes are collected by a background job. */
  deleteRequest: ownedWorkspaceProcedure
    .input(z.object({ request: idSchema }))
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      const deleted = await ctx.db.transaction((tx) =>
        deleteRequest(tx, scopeOf(ctx.workspace), input.request),
      );
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found." });
      await wakeJobRunners(ctx.bus);
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [readsKey(ctx.workspace.id)]);
      return null;
    }),

  /** Deletes a session with its requests; collection of blobs and nodes follows in the background. */
  deleteSession: ownedWorkspaceProcedure
    .input(z.object({ session: idSchema }))
    .output(z.null())
    .mutation(async ({ ctx, input }) => {
      const deleted = await ctx.db.transaction((tx) =>
        deleteSession(tx, scopeOf(ctx.workspace), input.session),
      );
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "Session not found." });
      await wakeJobRunners(ctx.bus);
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [readsKey(ctx.workspace.id)]);
      return null;
    }),
});
