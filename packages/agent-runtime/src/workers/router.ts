import { TRPCError } from "@trpc/server";
import { WORKER_ENROLLMENT_TTL_MS, workerEnrollmentBundleSchema } from "contracts/worker/auth";
import { workerDirectorySchema, workerIdSchema } from "contracts/worker/chat-tools";
import { workerSandboxCapabilitySchema } from "contracts/worker/presence";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { workerAcpRouter } from "../acp/router";
import { localUsageMachineProcedures } from "../usage/local";
import { newId } from "platform/db/id";
import { workers } from "platform/db/schema/workers";
import { workerEnrollments } from "../db/schema/workers";
import { invalidate } from "platform/live/invalidations";
import { liveInput, liveSubscription } from "platform/live/subscription";
import { takeRateLimit } from "platform/rate-limit/limits";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { workerDownlink, type WorkerNotice } from "./downlink";
import {
  revokeWorkerGatewayKey,
  workerGatewayMachineProcedures,
  workerGatewayProcedures,
} from "./gateway";
import { workerAuthProcedures } from "./identity";
import { randomToken, tokenDigest, workerAuthUnavailable } from "./issuer";
import { deleteWorkerKeys, workerKeyQueries, workerTrustProcedures } from "./keys";
import { localAiMachineProcedures, localAiOwnerProcedures } from "./local-ai";
import { machineMetricsMachineProcedures, machineMetricsOwnerProcedures } from "./metrics";
import { clearPresence, lastSeen, reportPresence, sandboxCapability } from "./presence";
import { workerProcedure } from "./procedures";
import { WORKER_REVOKED_CHANNEL } from "./sockets";
import { workerTaskProcedures } from "./tasks";
import { skillTaskProcedures } from "./skill-settings";

/** Workers listed per workspace (identities, revoked ones included). */
const MAX_LISTED_WORKERS = 100;

const workerSummarySchema = z.object({
  workerId: z.string(),
  name: z.string(),
  status: z.enum(["active", "revoked"]),
  identityEpoch: z.number(),
  createdAt: z.number(),
  /** Last heartbeat (epoch ms) while inside the online window, else `null`. */
  lastSeenAt: z.number().nullable(),
  tempDirectory: z.string().nullable(),
  gateway: z.object({
    access: z.enum(["off", "pending", "active"]),
    telemetry: z.enum(["workspace", "off"]),
  }),
  /**
   * The Worker's last reported Docker Sandboxes capability (advisory labelling for pickers),
   * `null` when it reported none inside the presence window.
   */
  sandbox: workerSandboxCapabilitySchema.nullable(),
});

const workerMetadataSchema = z.object({
  workerId: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  status: z.literal("active"),
  identityEpoch: z.number(),
});

/**
 * Owner management of a workspace's Workers (`workers.*`). Worker configuration is owner-only, as
 * in Convex; members see Workers only through the chats the owner configured.
 */
export const workersRouter = router({
  /**
   * The workspace's Worker identities with presence and Gateway state, oldest first. Active means
   * not revoked, not online: compare `lastSeenAt` with `isWorkerOnline`.
   */
  list: ownedWorkspaceProcedure.output(z.array(workerSummarySchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(workers)
      .where(eq(workers.workspaceId, ctx.workspace.id))
      .orderBy(asc(workers.createdAt))
      .limit(MAX_LISTED_WORKERS);
    const activeIds = rows.filter((row) => row.status === "active").map((row) => row.id);
    const [seen, sandbox] = await Promise.all([
      lastSeen(ctx.kv, activeIds),
      sandboxCapability(ctx.kv, activeIds),
    ]);
    return rows.map((row) => ({
      workerId: row.id,
      name: row.name,
      status: row.status,
      identityEpoch: row.identityEpoch,
      createdAt: row.createdAt.getTime(),
      lastSeenAt: seen.get(row.id) ?? null,
      tempDirectory: row.tempDirectory,
      gateway: { access: row.gatewayAccess, telemetry: row.gatewayTelemetry },
      sandbox: sandbox.get(row.id) ?? null,
    }));
  }),

  /**
   * Creates a setup code for a new Worker: stores only the token's digest and returns the server
   * half of the code (`contracts/worker/auth` `WorkerEnrollmentBundle`), shown once. The browser
   * adds a pairing secret the server never sees, so the workspace needs keys first. Owner only.
   */
  createEnrollment: ownedWorkspaceProcedure
    .input(z.object({ name: z.string().trim().min(1).max(80) }))
    .output(workerEnrollmentBundleSchema)
    .mutation(async ({ ctx, input }) => {
      const issuer = ctx.workerIssuer ?? workerAuthUnavailable();
      if (ctx.workspace.keyEpoch === null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Set up workspace keys before adding a Worker.",
        });
      }
      const limited = await takeRateLimit(ctx.kv, "workerSetup", ctx.workspace.id);
      if (!limited.ok) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many setup codes." });
      }

      const token = randomToken();
      const tokenHash = (await tokenDigest(token))!;
      const id = newId();
      const expiresAt = Date.now() + WORKER_ENROLLMENT_TTL_MS;
      await ctx.db.insert(workerEnrollments).values({
        id,
        workspaceId: ctx.workspace.id,
        kind: "enroll",
        tokenHash,
        name: input.name,
        expiresAt: new Date(expiresAt),
      });
      return { serverUrl: issuer.origin, enrollmentId: id, token, expiresAt };
    }),

  /**
   * Creates a re-enrollment code for an existing active Worker, under the same gates as
   * `createEnrollment`: the enrollment row is pre-bound to that Worker, so completing it rotates
   * the Worker's key in place instead of inserting a new identity. The browser builds the
   * `radium-worker-v4.` code from this bundle (see `contracts/worker/auth`). Owner only.
   */
  createReenrollment: ownedWorkspaceProcedure
    .input(z.object({ workerId: workerIdSchema }))
    .output(workerEnrollmentBundleSchema)
    .mutation(async ({ ctx, input }) => {
      const issuer = ctx.workerIssuer ?? workerAuthUnavailable();
      if (ctx.workspace.keyEpoch === null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Set up workspace keys before adding a Worker.",
        });
      }
      const [target] = await ctx.db
        .select({ name: workers.name })
        .from(workers)
        .where(
          and(
            eq(workers.id, input.workerId),
            eq(workers.workspaceId, ctx.workspace.id),
            eq(workers.status, "active"),
          ),
        );
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Worker not found." });
      const limited = await takeRateLimit(ctx.kv, "workerSetup", ctx.workspace.id);
      if (!limited.ok) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many setup codes." });
      }

      const token = randomToken();
      const tokenHash = (await tokenDigest(token))!;
      const id = newId();
      const expiresAt = Date.now() + WORKER_ENROLLMENT_TTL_MS;
      await ctx.db.insert(workerEnrollments).values({
        id,
        workspaceId: ctx.workspace.id,
        kind: "reenroll",
        tokenHash,
        name: target.name,
        expiresAt: new Date(expiresAt),
        workerId: input.workerId,
      });
      return { serverUrl: issuer.origin, enrollmentId: id, token, expiresAt };
    }),

  /** Cancels an unused setup code; an enrolled Worker is revoked with `revoke`. Owner only. */
  revokeEnrollment: ownedWorkspaceProcedure
    .input(z.object({ enrollmentId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({ requestId: workerEnrollments.requestId })
        .from(workerEnrollments)
        .where(
          and(
            eq(workerEnrollments.id, input.enrollmentId),
            eq(workerEnrollments.workspaceId, ctx.workspace.id),
          ),
        );
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Setup code not found." });
      // Completed means a completion stamped its request id; a re-enrollment row carries its
      // target Worker from minting, so `workerId` alone no longer proves use.
      if (row.requestId !== null) {
        throw new TRPCError({ code: "CONFLICT", message: "This setup code was already used." });
      }
      await ctx.db
        .update(workerEnrollments)
        .set({ revoked: true })
        .where(eq(workerEnrollments.id, input.enrollmentId));
    }),

  /**
   * Revokes a Worker for good: bumps its identity epoch (its tokens stop working on the next
   * call), revokes its Gateway key, deletes its E2EE keys and pairings (nothing is sealed to it
   * even before the owner signs a roster without it) and closes its sockets on every server
   * process. Idempotent. Owner only.
   */
  revoke: ownedWorkspaceProcedure
    .input(z.object({ workerId: workerIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const revoked = await ctx.db.transaction(async (tx) => {
        const [worker] = await tx
          .update(workers)
          .set({
            status: "revoked",
            // Concurrent revokes cannot lose an increment.
            identityEpoch: sql`${workers.identityEpoch} + 1`,
            revokedAt: new Date(),
            gatewayAccess: "off",
            gatewayKeyId: null,
          })
          .where(
            and(
              eq(workers.id, input.workerId),
              eq(workers.workspaceId, ctx.workspace.id),
              eq(workers.status, "active"),
            ),
          )
          .returning({ id: workers.id });
        if (!worker) return false;
        await revokeWorkerGatewayKey(tx, worker.id);
        await deleteWorkerKeys(tx, worker.id);
        return true;
      });
      if (!revoked) return;

      await Promise.all([
        ctx.bus.publish(WORKER_REVOKED_CHANNEL, input.workerId),
        clearPresence(ctx.kv, input.workerId),
        invalidate(
          ctx.kv,
          [ctx.workspace.ownerId],
          [
            ...workerKeyQueries(ctx.workspace.id),
            { path: ["gateway", "keys", "list"], input: { workspace: ctx.workspace.id } },
          ],
        ),
      ]);
    }),

  localAi: router(localAiOwnerProcedures),
  machineMetrics: router(machineMetricsOwnerProcedures),

  ...workerGatewayProcedures,
});

/** The Worker's own API (`worker.*`), authenticated by its access token. */
export const workerRouter = router({
  auth: router(workerAuthProcedures),

  /** The calling Worker's own identity; fails for revoked or stale tokens like every call. */
  current: workerProcedure.output(workerMetadataSchema).query(({ ctx }) => ({
    workerId: ctx.worker.id,
    workspaceId: ctx.worker.workspaceId,
    name: ctx.worker.name,
    status: "active" as const,
    identityEpoch: ctx.worker.identityEpoch,
  })),

  /**
   * Heartbeat: the calling Worker is connected and its temp directory is `tempDirectory` (used for
   * chats without a Project folder on it). Sent on connect and every
   * `WORKER_HEARTBEAT_INTERVAL_MS`. Advisory: online state never authorizes dispatch.
   */
  reportPresence: workerProcedure
    .input(
      z.object({
        tempDirectory: workerDirectorySchema,
        sandbox: workerSandboxCapabilitySchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const returned = await reportPresence(ctx, ctx.worker.id, input.tempDirectory, input.sandbox);
      // A Worker returning from offline announces once, so the owner's open tabs refetch
      // `workers.list` and show it online again without a reload; steady-state beats announce
      // nothing. Best-effort like presence itself: a lost announcement must not fail the
      // heartbeat, and the web poll on the heartbeat cadence heals it within one beat.
      if (returned) {
        await invalidate(
          ctx.kv,
          [ctx.worker.ownerId],
          [{ path: ["workers", "list"], input: { workspace: ctx.worker.workspaceId } }],
        ).catch(() => undefined);
      }
    }),

  /**
   * The Worker's downlink: change notices (`WorkerNotice`) after which it re-reads that state.
   * Starts at the current end with a `sync`; a `sync` with `reset` (missed notices) means re-read
   * everything. Resumes after `lastEventId`; the socket closes on revocation and token expiry.
   */
  downlink: workerProcedure.input(liveInput).subscription(({ ctx, input, signal }) =>
    liveSubscription(ctx, {
      topic: workerDownlink(ctx.worker.id),
      lastEventId: input.lastEventId,
      from: "end",
      signal,
      parse: (data) => JSON.parse(data) as { notice: WorkerNotice },
    }),
  ),

  tasks: router(workerTaskProcedures),
  skillTasks: router(skillTaskProcedures),
  acp: workerAcpRouter,
  localAi: router(localAiMachineProcedures),
  machineMetrics: router(machineMetricsMachineProcedures),
  localUsage: router(localUsageMachineProcedures),
  ...workerTrustProcedures,
  ...workerGatewayMachineProcedures,
});
