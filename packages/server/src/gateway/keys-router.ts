import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { newId } from "platform/db/id";
import { apiKeys } from "platform/db/schema/gateway";
import { workspaces } from "platform/db/schema/workspaces";
import { invalidate } from "platform/live/invalidations";
import { router } from "platform/trpc/init";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import { generateGatewayKey, hashGatewayKey } from "./keys";

/** Active (unrevoked) keys per workspace. */
export const MAX_API_KEYS = 200;

const keyNameSchema = z.string().trim().min(1, "Key name is required.").max(128);

const keyIdInput = z.object({ key: z.string().min(1).max(64) });

const keyTelemetrySchema = z.enum(["workspace", "off"]);

const listedKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Masked display value; the key itself is shown once, at creation. */
  preview: z.string().nullable(),
  /** Set for a Worker's Gateway key (managed from the Worker, T8.3). */
  workerId: z.string().nullable(),
  telemetry: keyTelemetrySchema,
  /** Epoch ms. */
  createdAt: z.number(),
});

/** Query key of the owner's key list, invalidated after every key change. */
function keysKey(workspace: string) {
  return { path: ["gateway", "keys"], input: { workspace } };
}

/**
 * Gateway API keys of a workspace, owner-managed. Only a hash and a masked preview are stored;
 * revocation keeps the row so usage history keeps its attribution, and takes effect on the next
 * request (`authenticateGatewayKey` reads the row every time).
 */
export const keysRouter = router({
  /** Active keys, newest first. Owner only. */
  list: ownedWorkspaceProcedure.output(z.array(listedKeySchema)).query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.workspaceId, ctx.workspace.id), isNull(apiKeys.revokedAt)))
      .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id))
      .limit(MAX_API_KEYS);
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      preview: row.preview,
      workerId: row.workerId,
      telemetry: row.telemetry,
      createdAt: row.createdAt.getTime(),
    }));
  }),

  /** Create a key and return its value exactly once. Owner only. */
  create: ownedWorkspaceProcedure
    .input(z.object({ name: keyNameSchema }))
    .output(z.object({ id: z.string(), key: z.string(), preview: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const { key, preview } = generateGatewayKey();
      const id = newId();
      const hash = await hashGatewayKey(key);

      await ctx.db.transaction(async (tx) => {
        // The workspace row lock serializes creations against the key cap.
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, ctx.workspace.id))
          .for("update");
        const [{ active } = { active: 0 }] = await tx
          .select({ active: count() })
          .from(apiKeys)
          .where(and(eq(apiKeys.workspaceId, ctx.workspace.id), isNull(apiKeys.revokedAt)));
        if (active >= MAX_API_KEYS) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Key limit reached." });
        }
        await tx
          .insert(apiKeys)
          .values({ id, workspaceId: ctx.workspace.id, name: input.name, hash, preview });
      });

      await invalidate(ctx.kv, [ctx.workspace.ownerId], [keysKey(ctx.workspace.id)]);
      return { id, key, preview };
    }),

  /** Rename an active key. Owner only. */
  rename: ownedWorkspaceProcedure
    .input(keyIdInput.extend({ name: keyNameSchema }))
    .mutation(async ({ ctx, input }) => {
      const renamed = await ctx.db
        .update(apiKeys)
        .set({ name: input.name })
        .where(
          and(
            eq(apiKeys.id, input.key),
            eq(apiKeys.workspaceId, ctx.workspace.id),
            isNull(apiKeys.revokedAt),
          ),
        )
        .returning({ id: apiKeys.id });
      if (renamed.length === 0)
        throw new TRPCError({ code: "NOT_FOUND", message: "Key not found." });
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [keysKey(ctx.workspace.id)]);
    }),

  /**
   * Revoke a key permanently; requests with it fail from the next call on. Idempotent. Owner only.
   * Revoking a Worker's key leaves that Worker without Gateway access until the owner issues a
   * new one (`workers.issueGatewayKey`).
   */
  revoke: ownedWorkspaceProcedure.input(keyIdInput).mutation(async ({ ctx, input }) => {
    await ctx.db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiKeys.id, input.key),
          eq(apiKeys.workspaceId, ctx.workspace.id),
          isNull(apiKeys.revokedAt),
        ),
      );
    await invalidate(ctx.kv, [ctx.workspace.ownerId], [keysKey(ctx.workspace.id)]);
  }),

  /**
   * Include (`workspace`) or exclude (`off`) a key's requests from Gateway capture. Worker keys
   * follow their Worker's setting and are refused here. Owner only.
   */
  setTelemetry: ownedWorkspaceProcedure
    .input(keyIdInput.extend({ telemetry: keyTelemetrySchema }))
    .mutation(async ({ ctx, input }) => {
      const [key] = await ctx.db
        .select({ workerId: apiKeys.workerId })
        .from(apiKeys)
        .where(
          and(
            eq(apiKeys.id, input.key),
            eq(apiKeys.workspaceId, ctx.workspace.id),
            isNull(apiKeys.revokedAt),
          ),
        )
        .limit(1);
      if (!key) throw new TRPCError({ code: "NOT_FOUND", message: "Key not found." });
      if (key.workerId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Set Gateway telemetry for this key on its Worker in Settings → Workers.",
        });
      }

      await ctx.db
        .update(apiKeys)
        .set({ telemetry: input.telemetry })
        .where(eq(apiKeys.id, input.key));
      await invalidate(ctx.kv, [ctx.workspace.ownerId], [keysKey(ctx.workspace.id)]);
    }),
});
