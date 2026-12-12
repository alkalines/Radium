import { TRPCError } from "@trpc/server";
import {
  LOCAL_AI_COMMAND_EXPIRY_MS,
  LOCAL_AI_COMMAND_RETENTION_MS,
  LOCAL_AI_LOADED_TTL_MS,
  localAiCommandKindSchema,
  localAiCommandSummarySchema,
  localAiErrorCodeSchema,
  localAiErrorDetailSchema,
  localAiLoadedKey,
  localAiReportSchema,
  localAiSignedCommandInputSchema,
  type LocalAiReport,
  type LocalAiSignedCommandInput,
} from "contracts/local-ai/contract";
import {
  localAiEngineSchema,
  localAiProfileFieldError,
  localAiTuningProfileSchema,
} from "contracts/local-ai/profiles";
import {
  localAiOfferKey,
  RADIUM_LOCAL_AI_NPM,
  type ProviderModel,
} from "contracts/gateway/provider";
import { localAiOperationNotificationBody } from "contracts/notifications/contract";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { and, asc, desc, eq, inArray, lt } from "drizzle-orm";
import { localAiCommandStatement, toBase64Url, verify } from "radium-crypto";
import { z } from "zod";

import { localAiCommands, localAiStates, localAiTuningProfiles } from "../db/schema/local-ai";
import { workspaceProviders } from "gateway/db/schema/gateway";
import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { workers } from "platform/db/schema/workers";
import { activeIdentity } from "platform/e2ee/policy";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { NotificationPort } from "platform/trpc/context";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { notifyWorkers } from "./downlink";
import { certifiedWorkerKeys } from "./keys";
import { workerProcedure } from "./procedures";
import { requireActiveWorker } from "./selection";

/*
 * Local-AI management (`workers.localAi` owner procedures, `worker.localAi` machine procedures):
 * owner-signed sealed commands the Worker claims exactly once (payload erased on claim) and
 * bounded machine reports, mirroring the ACP command machinery. The server checks that the signer
 * is the workspace owner and that the Worker is certified; the Worker verifies every signature
 * itself before any engine action. Reports are advisory like presence and never authorize work.
 */

/** Pending commands a Worker reads per wake-up (metadata only). */
const ASSIGNED_COMMANDS_MAX = 16;
/** A stored report older than this is presented as stale (last-reported, not live). */
const LOCAL_AI_STATE_STALE_MS = 2 * 60_000;
/** Provider rows scanned per report for loaded markers; workspace providers are capped at 200. */
const LOADED_MARKER_PROVIDER_SCAN_MAX = 200;

const stateViewSchema = z.object({
  workerId: z.string(),
  observedAt: z.number().int().nonnegative().nullable(),
  stale: z.boolean(),
  report: localAiReportSchema.nullable(),
});

const profileViewSchema = z.object({
  workerId: z.string(),
  engine: localAiEngineSchema,
  modelId: z.string().nullable(),
  profile: localAiTuningProfileSchema,
  updatedAt: z.number(),
});

const claimSchema = z.object({
  commandId: z.string(),
  clientId: z.string(),
  kind: localAiCommandKindSchema,
  signed: z.object({
    clientId: z.string(),
    payload: z.string(),
    signature: z.string(),
    signerKeyId: z.string(),
  }),
});

/** Every local-AI refusal of a malformed or unverifiable signature looks the same. */
function invalidSignature(): never {
  throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid signature." });
}

/**
 * A signature by the workspace owner's active identity, which must be `signerKeyId`, over the
 * exact command statement. Mirrors ACP's `verifyUserSignature` (kept local: `workers/` does not
 * import `acp/policy`).
 */
async function verifyOwnerSignature(
  db: Database,
  input: {
    ownerId: string;
    workspaceId: string;
    workerId: string;
    kind: string;
    signed: LocalAiSignedCommandInput;
  },
): Promise<void> {
  const identity = await activeIdentity(db, input.ownerId);
  if (
    !identity ||
    identity.keyId !== input.signed.signerKeyId ||
    !(await verify(
      identity.signingPublicKey,
      localAiCommandStatement({
        workspaceId: input.workspaceId,
        workerId: input.workerId,
        kind: input.kind,
        clientId: input.signed.clientId,
        payload: input.signed.payload,
      }),
      input.signed.signature,
    ))
  ) {
    invalidSignature();
  }
}

/**
 * The Worker's keys while the owner's newest roster certifies it. Commands are sealed to these
 * keys, so an uncertified (unpaired, revoked, re-paired) Worker gets none. Mirrors ACP's
 * `requireCertifiedWorker` (kept local: `workers/` does not import `acp/policy`).
 */
async function requireCertifiedWorker(
  db: Database,
  workspace: { id: string; keyEpoch: number | null },
  workerId: string,
): Promise<void> {
  if (!(await certifiedWorkerKeys(db, workspace, workerId))) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This Worker is not paired. Certify it in Settings → Workers first.",
    });
  }
}

/**
 * Lifecycle verbs whose terminal receipt notifies the queuing owner. Quiet kinds (resolve,
 * preflight, retune, configure, sudo-credential changes) are absent on purpose: their outcomes
 * already surface in the dialog or row that asked, and notifying them would bury the operations
 * an owner actually waits on (a pull, a load, an install).
 */
const LOCAL_AI_OPERATION_VERBS: Record<string, string | undefined> = {
  pull: "Pull",
  load: "Load",
  unload: "Unload",
  remove: "Remove",
  start: "Start",
  stop: "Stop",
  install: "Install",
  uninstall: "Uninstall",
  relocate: "Relocate",
};

/**
 * The normal notification for one terminal local-AI outcome, best-effort through the host-wired
 * port (announced by job, like Worker-load alerts): fired only on the claimed→terminal transition
 * the receipt already guards, so a repeated receipt cannot double-notify, and a failed alert can
 * never fail the receipt itself. The sealed body names verb, Worker, backend hint, and fixed code
 * — never the model, which the server cannot read from the sealed, erased payload.
 */
async function notifyLocalAiOutcome(input: {
  notifyBestEffort: NotificationPort | null;
  db: Database;
  userId: string;
  workspaceId: string;
  workerName: string;
  kind: string;
  engine: string | null;
  status: "done" | "failed";
  errorCode?: string;
}): Promise<void> {
  const verb = LOCAL_AI_OPERATION_VERBS[input.kind];
  if (!input.notifyBestEffort || verb === undefined) return;
  const finished = input.status === "done";
  try {
    await input.notifyBestEffort(input.db, {
      userId: input.userId,
      workspaceId: input.workspaceId,
      kind: finished ? "local_ai_operation_finished" : "local_ai_operation_failed",
      body: localAiOperationNotificationBody({
        operation: `${verb} ${finished ? "finished" : "failed"}`,
        worker: input.workerName,
        ...(input.engine ? { engine: input.engine } : {}),
        ...(finished ? {} : { errorCode: input.errorCode ?? "LOCAL_AI_FAILED" }),
      }),
      announceByJob: true,
    });
  } catch {
    // Best-effort by contract: the receipt stands whether or not the alert landed.
  }
}

/** Tells the owner's tabs to refetch local-AI state, commands and profiles. Call after commit. */
async function announceLocalAiChange(
  kv: Kv,
  workspace: { id: string; ownerId: string },
): Promise<void> {
  await invalidate(
    kv,
    [workspace.ownerId],
    [
      { path: ["workers", "localAi", "state"], input: { workspace: workspace.id } },
      { path: ["workers", "localAi", "commands"], input: { workspace: workspace.id } },
      { path: ["workers", "localAi", "profiles"], input: { workspace: workspace.id } },
    ],
  );
}

/**
 * Whether a provider offer names the model a Worker reported (see `syncLoadedMarkers`). An
 * offer carrying an endpoint (Radium Local AI engine offers) must also name the endpoint the
 * report came from, so sibling offers of one model on different engines never share a
 * marker; a report without an endpoint keeps the upstream-id match as before.
 */
function offerMatchesModel(
  offer: ProviderModel,
  upstreamModelId: string | undefined,
  modelId: string,
  endpointUrl: string | undefined,
): boolean {
  if (offer.endpoint !== undefined && endpointUrl !== undefined && offer.endpoint !== endpointUrl) {
    return false;
  }
  if (upstreamModelId !== undefined && offer.upstream_model_id === upstreamModelId) return true;
  // An offer with no upstream override names the model by its catalogue slug.
  if (offer.upstream_model_id !== undefined) return false;
  return (
    offer.model === modelId || (upstreamModelId !== undefined && offer.model === upstreamModelId)
  );
}

/**
 * Advisory Gateway routing preference from a Worker report: set a loaded marker (with TTL) for
 * every enabled, non-tombstoned workspace provider offer matching a loaded model, and delete the
 * marker for models reported unloaded/stopped. Bounded per report (providers are capped
 * workspace-wide); markers expire on their own, so a vanished Worker decays to neutral.
 */
async function syncLoadedMarkers(
  db: Database,
  kv: Kv,
  workspaceId: string,
  report: LocalAiReport,
): Promise<void> {
  const loaded = report.models.filter(
    (model) => model.state === "loaded" && model.endpoint?.upstreamModelId,
  );
  const unloaded = report.models.filter(
    (model) => model.state === "unloaded" || model.state === "stopped",
  );
  if (loaded.length === 0 && unloaded.length === 0) return;

  const providers = await db
    .select({
      slug: workspaceProviders.slug,
      enabled: workspaceProviders.enabled,
      snapshot: workspaceProviders.snapshot,
      deletedAt: workspaceProviders.deletedAt,
    })
    .from(workspaceProviders)
    .where(eq(workspaceProviders.workspaceId, workspaceId))
    .limit(LOADED_MARKER_PROVIDER_SCAN_MAX);

  for (const provider of providers) {
    if (!provider.enabled || provider.deletedAt !== null) continue;
    // The one Radium Local AI provider marks per engine offer; older physical providers
    // keep their plain per-provider marker.
    const local = provider.snapshot.npm === RADIUM_LOCAL_AI_NPM;
    for (const offer of provider.snapshot.models) {
      const markerKey = localAiLoadedKey(
        workspaceId,
        provider.slug,
        offer.model,
        local ? localAiOfferKey(offer) : undefined,
      );
      for (const model of loaded) {
        if (
          !offerMatchesModel(
            offer,
            model.endpoint?.upstreamModelId,
            model.modelId,
            model.endpoint?.url,
          )
        ) {
          continue;
        }
        await kv.set(markerKey, JSON.stringify({ loadedAt: report.observedAt }), {
          ttlMs: LOCAL_AI_LOADED_TTL_MS,
        });
      }
      for (const model of unloaded) {
        if (
          !offerMatchesModel(
            offer,
            model.endpoint?.upstreamModelId,
            model.modelId,
            model.endpoint?.url,
          )
        ) {
          continue;
        }
        await kv.delete(markerKey);
      }
    }
  }
}

/** Owner procedures of the `workers.localAi` router. Owner only, like all Worker configuration. */
export const localAiOwnerProcedures = {
  /**
   * Reported local-AI state per active Worker of the workspace (revoked Workers drop out of the
   * owner's view). A Worker that never reported, or whose report is older than two minutes, reads
   * as `stale` with its last report (or `null`): honest last-reported state, never live.
   */
  state: ownedWorkspaceProcedure.output(z.array(stateViewSchema)).query(async ({ ctx }) => {
    const active = await ctx.db
      .select({ id: workers.id })
      .from(workers)
      .where(and(eq(workers.workspaceId, ctx.workspace.id), eq(workers.status, "active")))
      .orderBy(asc(workers.createdAt))
      .limit(200);
    if (active.length === 0) return [];
    const rows = await ctx.db
      .select()
      .from(localAiStates)
      .where(
        and(
          eq(localAiStates.workspaceId, ctx.workspace.id),
          inArray(
            localAiStates.workerId,
            active.map((worker) => worker.id),
          ),
        ),
      );
    const byWorker = new Map(rows.map((row) => [row.workerId, row]));
    const now = Date.now();
    return active.map((worker) => {
      const row = byWorker.get(worker.id);
      if (!row) {
        return { workerId: worker.id, observedAt: null, stale: true, report: null };
      }
      const observedAt = row.observedAt.getTime();
      return {
        workerId: worker.id,
        observedAt,
        stale: now - observedAt > LOCAL_AI_STATE_STALE_MS,
        report: row.report,
      };
    });
  }),

  /**
   * Queues one owner-signed, sealed management command for a certified Worker and wakes it.
   * The signed `clientId` is the idempotency key per Worker: a retry by the same owner for the
   * same kind returns the stored command; another use of the id is refused.
   *
   * `engine` is an optional unsigned routing/display hint: the engine lives inside the sealed
   * payload the server cannot read, so the hint may be absent or wrong and is never used for
   * authorization (the same unsigned-metadata role ACP stores beside its sealed commands).
   */
  queue: ownedWorkspaceProcedure
    .input(
      z.object({
        workerId: workerIdSchema,
        kind: localAiCommandKindSchema,
        engine: localAiEngineSchema.optional(),
        signed: localAiSignedCommandInputSchema,
      }),
    )
    .output(z.object({ id: z.string(), created: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const command = await ctx.db.transaction(async (tx) => {
        await requireActiveWorker(tx, ctx.workspace.id, input.workerId);
        await requireCertifiedWorker(tx, ctx.workspace, input.workerId);
        await verifyOwnerSignature(tx, {
          ownerId: ctx.workspace.ownerId,
          workspaceId: ctx.workspace.id,
          workerId: input.workerId,
          kind: input.kind,
          signed: input.signed,
        });
        const [inserted] = await tx
          .insert(localAiCommands)
          .values({
            id: newId(),
            workspaceId: ctx.workspace.id,
            workerId: input.workerId,
            kind: input.kind,
            engine: input.engine ?? null,
            clientId: input.signed.clientId,
            payload: toBuffer(input.signed.payload),
            signature: toBuffer(input.signed.signature),
            signerKeyId: input.signed.signerKeyId,
            status: "pending",
            byUserId: ctx.identity.id,
          })
          .onConflictDoNothing()
          .returning({ id: localAiCommands.id });
        if (inserted) return { id: inserted.id, created: true };

        const [existing] = await tx
          .select({
            id: localAiCommands.id,
            byUserId: localAiCommands.byUserId,
            kind: localAiCommands.kind,
          })
          .from(localAiCommands)
          .where(
            and(
              eq(localAiCommands.workerId, input.workerId),
              eq(localAiCommands.clientId, input.signed.clientId),
            ),
          );
        if (!existing || existing.byUserId !== ctx.identity.id || existing.kind !== input.kind) {
          throw new TRPCError({ code: "CONFLICT", message: "This command id is already in use." });
        }
        return { id: existing.id, created: false };
      });
      if (command.created) {
        await Promise.all([
          notifyWorkers(ctx.kv, [input.workerId], "local-ai"),
          announceLocalAiChange(ctx.kv, ctx.workspace),
        ]);
      }
      return command;
    }),

  /**
   * Saves the desired tuning profile for one (Worker, engine, model), validated against the
   * engine's schema and the cross-field rules (a non-loopback bind needs the explicit opt-in).
   * The refusing message names the offending field. Applied on the Worker at its next restart.
   */
  saveProfile: ownedWorkspaceProcedure
    .input(
      z.object({
        workerId: workerIdSchema,
        engine: localAiEngineSchema,
        modelId: z.string().trim().min(1).max(256).optional(),
        profile: localAiTuningProfileSchema,
      }),
    )
    .output(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (input.profile.engine !== input.engine) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid tuning profile field: engine.",
        });
      }
      const field = localAiProfileFieldError(input.profile);
      if (field) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Invalid tuning profile field: ${field}.`,
        });
      }
      await requireActiveWorker(ctx.db, ctx.workspace.id, input.workerId);
      const modelId = input.modelId ?? "";
      const savedRows = await ctx.db
        .insert(localAiTuningProfiles)
        .values({
          id: newId(),
          workspaceId: ctx.workspace.id,
          workerId: input.workerId,
          engine: input.engine,
          modelId,
          profile: input.profile,
          updatedByUserId: ctx.identity.id,
        })
        .onConflictDoUpdate({
          target: [
            localAiTuningProfiles.workerId,
            localAiTuningProfiles.engine,
            localAiTuningProfiles.modelId,
          ],
          set: {
            profile: input.profile,
            updatedByUserId: ctx.identity.id,
            updatedAt: new Date(),
          },
        })
        .returning({ id: localAiTuningProfiles.id });
      const saved = savedRows[0];
      if (!saved) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not save profile." });
      }
      await announceLocalAiChange(ctx.kv, ctx.workspace);
      return { id: saved.id };
    }),

  /** The workspace's desired tuning profiles, engine-level (`modelId: null`) and per-model. */
  profiles: ownedWorkspaceProcedure.output(z.array(profileViewSchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(localAiTuningProfiles)
      .where(eq(localAiTuningProfiles.workspaceId, ctx.workspace.id))
      .orderBy(
        asc(localAiTuningProfiles.workerId),
        asc(localAiTuningProfiles.engine),
        asc(localAiTuningProfiles.modelId),
      )
      .limit(512);
    return rows.map((row) => ({
      workerId: row.workerId,
      engine: row.engine,
      modelId: row.modelId === "" ? null : row.modelId,
      profile: row.profile,
      updatedAt: row.updatedAt.getTime(),
    }));
  }),

  /** Recent commands of the workspace (or one Worker), newest first. Payloads never leave. */
  commands: ownedWorkspaceProcedure
    .input(
      z.object({
        workerId: workerIdSchema.optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
    )
    .output(z.array(localAiCommandSummarySchema))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(localAiCommands)
        .where(
          and(
            eq(localAiCommands.workspaceId, ctx.workspace.id),
            input.workerId ? eq(localAiCommands.workerId, input.workerId) : undefined,
          ),
        )
        .orderBy(desc(localAiCommands.createdAt), desc(localAiCommands.id))
        .limit(input.limit ?? 50);
      return rows.map((row) => ({
        id: row.id,
        clientId: row.clientId,
        kind: row.kind,
        engine: row.engine,
        status: row.status,
        errorCode: row.errorCode,
        detail: row.errorDetail ?? null,
        createdAt: row.createdAt.getTime(),
        finishedAt: row.finishedAt?.getTime() ?? null,
        byUserId: row.byUserId,
      }));
    }),
};

/** Machine procedures of the `worker.localAi` router (revocation refuses the next call). */
export const localAiMachineProcedures = {
  /** Pending commands of this Worker, oldest first (metadata only). */
  commands: workerProcedure
    .output(
      z.array(
        z.object({
          id: z.string(),
          clientId: z.string(),
          kind: localAiCommandKindSchema,
          createdAt: z.number(),
        }),
      ),
    )
    .query(async ({ ctx }) => {
      const rows = await ctx.db
        .select({
          id: localAiCommands.id,
          clientId: localAiCommands.clientId,
          kind: localAiCommands.kind,
          createdAt: localAiCommands.createdAt,
        })
        .from(localAiCommands)
        .where(
          and(eq(localAiCommands.workerId, ctx.worker.id), eq(localAiCommands.status, "pending")),
        )
        .orderBy(asc(localAiCommands.createdAt), asc(localAiCommands.id))
        .limit(ASSIGNED_COMMANDS_MAX);
      return rows.map((row) => ({ ...row, createdAt: row.createdAt.getTime() }));
    }),

  /**
   * Claims a pending command once and erases its sealed payload in the same statement that returns
   * it, so it can never be replayed. `null`: not this Worker's, or already claimed.
   */
  claim: workerProcedure
    .input(z.object({ commandId: z.string().min(1).max(64) }))
    .output(claimSchema.nullable())
    .mutation(async ({ ctx, input }) => {
      const claimed = await ctx.db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(localAiCommands)
          .where(
            and(
              eq(localAiCommands.id, input.commandId),
              eq(localAiCommands.workerId, ctx.worker.id),
              eq(localAiCommands.status, "pending"),
            ),
          )
          .for("update");
        if (!row?.payload || !row.signature) return null;
        const payload: Uint8Array = row.payload;
        const signature: Uint8Array = row.signature;
        await tx
          .update(localAiCommands)
          .set({ status: "claimed", claimedAt: new Date(), payload: null, signature: null })
          .where(eq(localAiCommands.id, row.id));
        return {
          id: row.id,
          clientId: row.clientId,
          kind: row.kind,
          signerKeyId: row.signerKeyId,
          payload,
          signature,
        };
      });
      if (!claimed) return null;
      return {
        commandId: claimed.id,
        clientId: claimed.clientId,
        kind: claimed.kind,
        signed: {
          clientId: claimed.clientId,
          payload: toBase64Url(claimed.payload),
          signature: toBase64Url(claimed.signature),
          signerKeyId: claimed.signerKeyId,
        },
      };
    }),

  /**
   * Terminal receipt of a claimed command. Repeating the same status is a no-op; the error is a
   * fixed code, plus optionally the Worker's bounded, redacted excerpt of the engine's own
   * output for the failure — never a constructed command line or a secret (bounded by schema).
   */
  finish: workerProcedure
    .input(
      z.object({
        commandId: z.string().min(1).max(64),
        status: z.enum(["done", "failed"]),
        error: localAiErrorCodeSchema.optional(),
        detail: localAiErrorDetailSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [updated] = await ctx.db
        .update(localAiCommands)
        .set({
          status: input.status,
          errorCode: input.error ?? null,
          errorDetail: input.detail ?? null,
          finishedAt: new Date(),
        })
        .where(
          and(
            eq(localAiCommands.id, input.commandId),
            eq(localAiCommands.workerId, ctx.worker.id),
            eq(localAiCommands.status, "claimed"),
          ),
        )
        .returning({
          id: localAiCommands.id,
          kind: localAiCommands.kind,
          engine: localAiCommands.engine,
          byUserId: localAiCommands.byUserId,
          workspaceId: localAiCommands.workspaceId,
        });
      if (updated) {
        await announceLocalAiChange(ctx.kv, {
          id: ctx.worker.workspaceId,
          ownerId: ctx.worker.ownerId,
        });
        await notifyLocalAiOutcome({
          notifyBestEffort: ctx.notifyBestEffort,
          db: ctx.db,
          userId: updated.byUserId ?? ctx.worker.ownerId,
          workspaceId: updated.workspaceId,
          workerName: ctx.worker.name,
          kind: updated.kind,
          engine: updated.engine,
          status: input.status,
          errorCode: input.error,
        });
        return;
      }
      const [row] = await ctx.db
        .select({ status: localAiCommands.status })
        .from(localAiCommands)
        .where(
          and(eq(localAiCommands.id, input.commandId), eq(localAiCommands.workerId, ctx.worker.id)),
        );
      // Pruned, or already finished with this status: an acknowledged retry.
      if (!row || row.status === input.status) return;
      throw new TRPCError({ code: "CONFLICT", message: "This command is already closed." });
    }),

  /**
   * Process-start recovery: the outcome of commands claimed before a restart is unknown, so they
   * fail and are never replayed.
   */
  recover: workerProcedure.output(z.object({ failed: z.number() })).mutation(async ({ ctx }) => {
    const failed = await ctx.db
      .update(localAiCommands)
      .set({ status: "failed", errorCode: "LOCAL_AI_FAILED", finishedAt: new Date() })
      .where(
        and(eq(localAiCommands.workerId, ctx.worker.id), eq(localAiCommands.status, "claimed")),
      )
      .returning({
        id: localAiCommands.id,
        kind: localAiCommands.kind,
        engine: localAiCommands.engine,
        byUserId: localAiCommands.byUserId,
        workspaceId: localAiCommands.workspaceId,
      });
    if (failed.length > 0) {
      await announceLocalAiChange(ctx.kv, {
        id: ctx.worker.workspaceId,
        ownerId: ctx.worker.ownerId,
      });
      // A claimed command whose outcome a restart lost is a failed operation to its owner,
      // notified exactly once here just as a receipted failure is in `finish`.
      for (const row of failed) {
        await notifyLocalAiOutcome({
          notifyBestEffort: ctx.notifyBestEffort,
          db: ctx.db,
          userId: row.byUserId ?? ctx.worker.ownerId,
          workspaceId: row.workspaceId,
          workerName: ctx.worker.name,
          kind: row.kind,
          engine: row.engine,
          status: "failed",
          errorCode: "LOCAL_AI_FAILED",
        });
      }
    }
    return { failed: failed.length };
  }),

  /**
   * Stores this Worker's bounded observed state (future `observedAt` clamps to the server clock),
   * refreshes the advisory loaded markers for the Gateway from it, and tells the owner to refetch.
   * Marker writes are best-effort: a Valkey failure must not fail the report or the Worker's tasks.
   */
  report: workerProcedure.input(localAiReportSchema).mutation(async ({ ctx, input }) => {
    if (input.workerId !== ctx.worker.id) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Report worker does not match the calling Worker.",
      });
    }
    const observedAt = Math.min(input.observedAt, Date.now());
    const report: LocalAiReport = { ...input, observedAt };
    await ctx.db
      .insert(localAiStates)
      .values({
        workerId: ctx.worker.id,
        workspaceId: ctx.worker.workspaceId,
        report,
        observedAt: new Date(observedAt),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: localAiStates.workerId,
        set: {
          workspaceId: ctx.worker.workspaceId,
          report,
          observedAt: new Date(observedAt),
          updatedAt: new Date(),
        },
      });
    try {
      await syncLoadedMarkers(ctx.db, ctx.kv, ctx.worker.workspaceId, report);
    } catch {
      // Loaded markers are an advisory routing preference with a TTL; reporting must not fail
      // on them (the report itself is already stored).
    }
    await announceLocalAiChange(ctx.kv, {
      id: ctx.worker.workspaceId,
      ownerId: ctx.worker.ownerId,
    });
  }),
};

/**
 * Set-based local-AI retention (`workers:prune`): finished command receipts after the retention
 * window, and commands no Worker claimed within the expiry window. Claimed commands are left to
 * the Worker's own `recover`.
 */
export async function pruneLocalAi(db: Database, now: number = Date.now()) {
  return db.transaction(async (tx) => {
    const finished = await tx
      .delete(localAiCommands)
      .where(
        and(
          inArray(localAiCommands.status, ["done", "failed"]),
          lt(localAiCommands.finishedAt, new Date(now - LOCAL_AI_COMMAND_RETENTION_MS)),
        ),
      )
      .returning({ id: localAiCommands.id });
    const expired = await tx
      .delete(localAiCommands)
      .where(
        and(
          eq(localAiCommands.status, "pending"),
          lt(localAiCommands.createdAt, new Date(now - LOCAL_AI_COMMAND_EXPIRY_MS)),
        ),
      )
      .returning({ id: localAiCommands.id });
    return { finished: finished.length, expired: expired.length };
  });
}
