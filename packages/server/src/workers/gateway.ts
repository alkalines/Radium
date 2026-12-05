import { TRPCError } from "@trpc/server";
import { workerIdSchema } from "contracts/worker/chat-tools";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { newId } from "platform/db/id";
import { apiKeys } from "platform/db/schema/gateway";
import { workers } from "platform/db/schema/workers";
import { hashGatewayKey, generateGatewayKey } from "../gateway/keys";
import { invalidate } from "platform/live/invalidations";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { notifyWorkers } from "./downlink";
import { workerProcedure } from "./procedures";

/*
 * Gateway access for a Worker's ACP agents (docs/deprecated/ACP/Agents.md "Gateway mode"). The owner switches
 * it on (`pending`); the Worker then mints its own Gateway key, whose value only the Worker ever
 * sees (`active`). Switching it off, re-issuing or revoking the Worker revokes that key.
 */

const accessSchema = z.enum(["off", "pending", "active"]);
const telemetrySchema = z.enum(["workspace", "off"]);

const workerInput = z.object({ workerId: workerIdSchema });

/** Revokes the Worker's current Gateway key, if any, in the caller's transaction. */
export async function revokeWorkerGatewayKey(tx: Database, workerId: string): Promise<void> {
  await tx
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.workerId, workerId), isNull(apiKeys.revokedAt)));
}

/** Locks an active Worker of the workspace for a Gateway change, or `NOT_FOUND`. */
async function lockActiveWorker(tx: Database, workspaceId: string, workerId: string) {
  const [worker] = await tx
    .select()
    .from(workers)
    .where(
      and(
        eq(workers.id, workerId),
        eq(workers.workspaceId, workspaceId),
        eq(workers.status, "active"),
      ),
    )
    .for("update");
  if (!worker) throw new TRPCError({ code: "NOT_FOUND", message: "Worker not found." });
  return worker;
}

/** The owner's Worker list and Gateway keys changed; the Worker re-reads its Gateway state. */
async function announceGatewayChange(
  kv: Kv,
  workspace: { id: string; ownerId: string },
  workerId: string,
) {
  await Promise.all([
    invalidate(
      kv,
      [workspace.ownerId],
      [
        { path: ["workers", "list"], input: { workspace: workspace.id } },
        { path: ["gateway", "keys", "list"], input: { workspace: workspace.id } },
      ],
    ),
    notifyWorkers(kv, [workerId], "gateway"),
  ]);
}

/** Owner procedures of the `workers` router. */
export const workerGatewayProcedures = {
  /**
   * Turns Gateway access on (`pending`: the Worker may mint a key) or off (revokes its key).
   * Turning it on again while pending or active changes nothing. Owner only.
   */
  setGatewayAccess: ownedWorkspaceProcedure
    .input(workerInput.extend({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const worker = await lockActiveWorker(tx, ctx.workspace.id, input.workerId);
        if (input.enabled && worker.gatewayAccess !== "off") return;
        await revokeWorkerGatewayKey(tx, worker.id);
        await tx
          .update(workers)
          .set({ gatewayAccess: input.enabled ? "pending" : "off", gatewayKeyId: null })
          .where(eq(workers.id, worker.id));
      });
      await announceGatewayChange(ctx.kv, ctx.workspace, input.workerId);
    }),

  /** Revokes the Worker's Gateway key so it mints a new one. Owner only. */
  issueGatewayKey: ownedWorkspaceProcedure.input(workerInput).mutation(async ({ ctx, input }) => {
    await ctx.db.transaction(async (tx) => {
      const worker = await lockActiveWorker(tx, ctx.workspace.id, input.workerId);
      if (worker.gatewayAccess === "off") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Gateway access is off on this Worker.",
        });
      }
      await revokeWorkerGatewayKey(tx, worker.id);
      await tx
        .update(workers)
        .set({ gatewayAccess: "pending", gatewayKeyId: null })
        .where(eq(workers.id, worker.id));
    });
    await announceGatewayChange(ctx.kv, ctx.workspace, input.workerId);
  }),

  /** Includes or excludes the Worker's Gateway requests from capture, key included. Owner only. */
  setGatewayTelemetry: ownedWorkspaceProcedure
    .input(workerInput.extend({ telemetry: telemetrySchema }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        const worker = await lockActiveWorker(tx, ctx.workspace.id, input.workerId);
        await tx
          .update(workers)
          .set({ gatewayTelemetry: input.telemetry })
          .where(eq(workers.id, worker.id));
        await tx
          .update(apiKeys)
          .set({ telemetry: input.telemetry })
          .where(and(eq(apiKeys.workerId, worker.id), isNull(apiKeys.revokedAt)));
      });
      await announceGatewayChange(ctx.kv, ctx.workspace, input.workerId);
    }),
};

/** Machine procedures of the `worker` router. */
export const workerGatewayMachineProcedures = {
  /** The calling Worker's Gateway access and its current key id (never the key). */
  gatewayState: workerProcedure
    .output(z.object({ access: accessSchema, keyId: z.string().nullable() }))
    .query(async ({ ctx }) => {
      const [row] = await ctx.db
        .select({ access: workers.gatewayAccess, keyId: workers.gatewayKeyId })
        .from(workers)
        .where(eq(workers.id, ctx.worker.id));
      return row ?? { access: "off" as const, keyId: null };
    }),

  /**
   * Mints the Worker's Gateway key while access is `pending` or `active` (replacing any previous
   * key) and returns its value once. The key is named after the Worker and follows its telemetry
   * setting.
   */
  mintGatewayKey: workerProcedure
    .output(z.object({ keyId: z.string(), key: z.string() }))
    .mutation(async ({ ctx }) => {
      const { key, preview } = generateGatewayKey();
      const keyId = newId();
      const hash = await hashGatewayKey(key);
      await ctx.db.transaction(async (tx) => {
        const worker = await lockActiveWorker(tx, ctx.worker.workspaceId, ctx.worker.id);
        if (worker.gatewayAccess === "off") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Gateway access is not ready to issue a key on this Worker.",
          });
        }
        await revokeWorkerGatewayKey(tx, worker.id);
        await tx.insert(apiKeys).values({
          id: keyId,
          workspaceId: worker.workspaceId,
          name: worker.name,
          hash,
          preview,
          workerId: worker.id,
          telemetry: worker.gatewayTelemetry,
        });
        await tx
          .update(workers)
          .set({ gatewayAccess: "active", gatewayKeyId: keyId })
          .where(eq(workers.id, worker.id));
      });
      await invalidate(
        ctx.kv,
        [ctx.worker.ownerId],
        [
          { path: ["workers", "list"], input: { workspace: ctx.worker.workspaceId } },
          { path: ["gateway", "keys", "list"], input: { workspace: ctx.worker.workspaceId } },
        ],
      );
      return { keyId, key };
    }),
};
