import { TRPCError } from "@trpc/server";
import {
  connectors,
  operations,
  type ConnectorRequest,
  type PlaygroundGeneration,
} from "contracts/gateway/playground";
import { and, eq } from "drizzle-orm";
import { newId } from "platform/db/id";
import type { Database } from "platform/ports/types";
import { playgroundHistory } from "../db/schema/gateway";
import { z } from "zod";
import { router } from "platform/trpc/init";
import type { ConnectorPort } from "platform/trpc/context";
import { ownedWorkspaceProcedure } from "platform/workspaces/procedures";
import type { GatewayDeps } from "../deps";
import { createDecisions, createExtraction } from "./decisions/service";
import { createEmbedding } from "./embeddings";
import type { PipelineCompletionContext } from "./pipeline";

/** Both entry points use the protocol services, including their error envelopes and settlement. */
export function createConnectorPort(deps: GatewayDeps): ConnectorPort {
  return {
    async list(workspaceId) {
      const entries = await deps.store.listRoutableModels(workspaceId);
      return operations.map((operation) => ({
        operation,
        models: entries
          .filter(({ model }) => model.type === connectors[operation].type)
          .map(({ model }) => model.slug),
      }));
    },
    async run(request, scope) {
      const start = performance.now();
      let cost: number | undefined;
      const context: PipelineCompletionContext = {
        deps,
        ...scope,
        onGeneration(generation) {
          cost = generation.reportedCost ?? generation.estimatedCost;
        },
      };
      let response: Response;
      if (request.operation === "decisions") {
        response = await createDecisions(request.body, context);
      } else if (request.operation === "extractions") {
        response = await createExtraction(request.body, context);
      } else {
        response = await createEmbedding(request.body, context);
      }
      const body: unknown = await response.json();
      return {
        status: response.status,
        latency: Math.round(performance.now() - start),
        cost,
        body,
      };
    },
  };
}

const maxBytes = 1_500_000;

/** Serialize concurrent completions and deletes without holding a lock during inference. */
function cloudSessions(db: Database, workspaceId: string, userId: string) {
  const scope = and(
    eq(playgroundHistory.workspaceId, workspaceId),
    eq(playgroundHistory.userId, userId),
  );
  async function change(entry: PlaygroundGeneration | string) {
    await db.transaction(async (tx) => {
      if (typeof entry !== "string") {
        await tx
          .insert(playgroundHistory)
          .values({ id: newId(), workspaceId, userId, entries: [] })
          .onConflictDoNothing();
      }
      const [row] = await tx.select().from(playgroundHistory).where(scope).for("update");
      if (!row) return;
      const entries =
        typeof entry === "string"
          ? row.entries.filter((item) => item.id !== entry)
          : [entry, ...row.entries].slice(0, 30);
      let bytes = 2;
      for (const [index, item] of entries.entries()) {
        bytes += Buffer.byteLength(JSON.stringify(item)) + (index ? 1 : 0);
        if (bytes > maxBytes) {
          if (index === 0) throw new Error("Generation exceeds cloud history limit");
          entries.length = index;
          break;
        }
      }
      await tx.update(playgroundHistory).set({ entries }).where(scope);
    });
  }
  return {
    async list() {
      const [row] = await db.select().from(playgroundHistory).where(scope);
      return row?.entries ?? [];
    },
    change,
  };
}

const playground = ownedWorkspaceProcedure.use(({ ctx, next, signal }) => {
  if (!ctx.connectors) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
  const connectors = ctx.connectors;
  const settings = ctx.workspace.settings.telemetry;
  const history = cloudSessions(ctx.db, ctx.workspace.id, ctx.identity.id);
  return next({
    ctx: {
      connectors,
      history,
      async generate(request: ConnectorRequest, temporary: boolean) {
        const result = await connectors.run(request, {
          workspaceId: ctx.workspace.id,
          signal,
          capture: settings.enabled ? { settings, userId: ctx.identity.id } : undefined,
        });
        if (temporary || result.status < 200 || result.status >= 300)
          return { ...result, saved: false };
        try {
          await history.change({ id: newId(), createdAt: Date.now(), request, result });
          return { ...result, saved: true };
        } catch {
          // A committed request must never be retried because history was unavailable.
          return { ...result, saved: false };
        }
      },
    },
  });
});

export const playgroundRouter = router({
  history: playground.query(({ ctx }) => ctx.history.list()),
  remove: playground
    .input(z.object({ id: z.string().min(1) }))
    .mutation(({ ctx, input }) => ctx.history.change(input.id)),
  list: playground.query(({ ctx }) => ctx.connectors.list(ctx.workspace.id)),
  decisions: playground
    .input(z.object({ body: connectors.decisions.request, temporary: z.boolean().default(false) }))
    .mutation(({ ctx, input }) =>
      ctx.generate({ operation: "decisions", body: input.body }, input.temporary),
    ),
  extractions: playground
    .input(
      z.object({ body: connectors.extractions.request, temporary: z.boolean().default(false) }),
    )
    .mutation(({ ctx, input }) =>
      ctx.generate({ operation: "extractions", body: input.body }, input.temporary),
    ),
  embeddings: playground
    .input(z.object({ body: connectors.embeddings.request, temporary: z.boolean().default(false) }))
    .mutation(({ ctx, input }) =>
      ctx.generate({ operation: "embeddings", body: input.body }, input.temporary),
    ),
});
