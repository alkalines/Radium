import type { Experimental_ExtractionModelV4, LanguageModelV4 } from "@ai-sdk/provider";
import type { Hono } from "hono";

import { createCompletion, type CompletionContext } from "./gateway/completions";
import { createEmbedding, type EmbeddingContext } from "./gateway/embeddings";
import type { Embeddings_RequestBody_Type } from "./gateway/embeddings/types";
import { createGatewayRoutes } from "./gateway/http";
import {
  createInternalExtractionModel,
  type InternalExtractionContext,
} from "./gateway/decisions/internal-model";
import {
  createInternalModel,
  type InternalModelContext,
  type InternalModelSelection,
} from "./gateway/internal-model";
import type { ChatCompletions_RequestBody_Type } from "./gateway/openai/types";
import { runModelSync } from "./gateway/model-sync";
import { runLimitsPoll } from "./limits/poll";
import { createSubscriptionRoutes } from "./subscriptions/routes";
import type { GatewayDeps } from "./deps";

/**
 * The gateway service the host composition root creates once per process from explicit deps
 * (see `deps.ts`) and hands to its HTTP surface, scheduled tasks and Chatroom turns. The tRPC
 * fragment (`gateway/router.ts`) stays a plain constant like the platform routers: its
 * procedures read the per-request database, auth and the host-wired notify port from the
 * platform context instead of closing over this object.
 */
export type GatewayService = {
  deps: GatewayDeps;
  /** OpenAI-compatible routes (`/api/openai/v1/*`), bound to these deps. */
  gatewayRoutes: Hono;
  /** ChatGPT subscription routes, bound to these deps. */
  subscriptionRoutes: Hono;
  /** Route one OpenAI-compatible request over these deps (see `gateway/completions`). */
  createCompletion(
    request: ChatCompletions_RequestBody_Type,
    context: Omit<CompletionContext, "deps">,
  ): Promise<Response>;
  /** Route one embeddings request over these deps (see `gateway/embeddings`). */
  createEmbedding(
    request: Embeddings_RequestBody_Type,
    context: Omit<EmbeddingContext, "deps">,
  ): Promise<Response>;
  /** Trusted in-process model over these deps (see `gateway/internal-model`). */
  createInternalModel(
    context: Omit<InternalModelContext, "deps">,
    modelId: string,
    selection: InternalModelSelection,
  ): LanguageModelV4;
  /** Trusted in-process extraction model over these deps (see `gateway/decisions/internal-model`). */
  createInternalExtractionModel(
    context: Omit<InternalExtractionContext, "deps">,
    modelId: string,
  ): Experimental_ExtractionModelV4;
  /** Recompute due budgets and poll due credentials (the `limits:poll` task). */
  runModelSync(): Promise<{ claimed: number }>;
  runLimitsPoll(): Promise<{ budgets: number; polled: number }>;
  /** Which of `slugs` the workspace can route right now, through the store seam. */
  routableModelSlugs(workspaceId: string, slugs: string[]): Promise<Set<string>>;
  /** Every model the workspace can route right now, through the store seam. */
  listRoutableModels: GatewayDeps["store"]["listRoutableModels"];
};

/** Bind the gateway services to `deps`; the host's one composition root calls this once. */
export function createGateway(deps: GatewayDeps): GatewayService {
  return {
    deps,
    gatewayRoutes: createGatewayRoutes(async () => deps),
    subscriptionRoutes: createSubscriptionRoutes(async () => deps),
    createCompletion: (request, context) => createCompletion(request, { ...context, deps }),
    createEmbedding: (request, context) => createEmbedding(request, { ...context, deps }),
    createInternalModel: (context, modelId, selection) =>
      createInternalModel({ ...context, deps }, modelId, selection),
    createInternalExtractionModel: (context, modelId) =>
      createInternalExtractionModel({ ...context, deps }, modelId),
    runModelSync: () => runModelSync(deps),
    runLimitsPoll: () =>
      runLimitsPoll({
        db: deps.store.db,
        kv: deps.kv,
        secrets: deps.secrets,
        config: deps.config,
        notify: deps.notify,
      }),
    routableModelSlugs: (workspaceId, slugs) => deps.store.routableModelSlugs(workspaceId, slugs),
    listRoutableModels: (workspaceId) => deps.store.listRoutableModels(workspaceId),
  };
}

export { createGatewayRoutes } from "./gateway/http";
export { gatewayRouter } from "./gateway/router";
export { createConnectorPort } from "./gateway/playground";
export { createSubscriptionRoutes } from "./subscriptions/routes";
export * from "./deps";
