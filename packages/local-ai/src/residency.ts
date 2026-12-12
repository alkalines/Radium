import { LocalAiError } from "./errors.js";
import type {
  EngineAdapter,
  EngineId,
  ModelInfo,
  ModelState,
  ResidencyPolicy,
  ResidentBudget,
} from "./types.js";

/**
 * Residency reconciliation: per-model pinned / on-demand / idle-TTL policies plus per-engine
 * resident budgets, planned purely from reported model state and applied through each
 * adapter's native unload. Automatic actions are always visible in the returned actions —
 * an engine that cannot unload natively is reported `unsupported`, never faked.
 */

/** Desired residency: policy by `"engine:modelId"`, budget by engine. */
export interface ResidencyDesired {
  perModel: Map<string, ResidencyPolicy>;
  budgets: Map<EngineId, ResidentBudget>;
}

/** One planned (or applied) automatic residency change. */
export interface ResidencyAction {
  engine: EngineId;
  modelId: string;
  action: "loaded" | "unloaded" | "evicted";
  reason?: "idle-ttl" | "budget" | "on-demand";
}

/** Inputs to the pure planner: reported models, desired policies/budgets, and "now" (epoch ms). */
export interface ResidencyInput {
  models: ModelInfo[];
  desired: ResidencyDesired;
  now: number;
}

/** Outcome of applying actions: what happened, and what the engine cannot do natively. */
export interface ResidencyApplyResult {
  applied: ResidencyAction[];
  unsupported: ResidencyAction[];
}

/** States holding memory/VRAM against a resident budget, exhaustively keyed by model state. */
const RESIDENT_STATES: Record<ModelState, boolean> = {
  pulling: false,
  loaded: true,
  unloaded: false,
  starting: true,
  stopping: false,
  stopped: false,
  removing: false,
  failed: false,
  unknown: false,
};

/**
 * Plan automatic residency changes from reported state. Pure: same inputs, same actions.
 *
 * - Idle TTL: a `loaded` on-demand model whose known last-used time is older than its TTL is
 *   unloaded (`idle-ttl`). Unknown last-used never TTL-unloads — idle cannot be known.
 * - Budget: while an engine's residents (loaded/starting) exceed `maxModels` — or, when the
 *   budget sets `maxBytes` and every resident's size is known, their summed bytes — evict
 *   least-recently-used first (`budget`). Pinned (manual) models are skipped even when LRU;
 *   busy states (starting/pulling/stopping/removing) and `unknown`-state models are treated
 *   as busy and never evicted; a model with unknown last-used counts as most-recent/protected
 *   rather than evictable on a guess.
 * - `on_demand` alone never auto-loads: loading is pulled by demand through the engine, so
 *   the planner only unloads/evicts. TTL-unloaded models no longer count against budgets.
 */
export function planResidency(input: ResidencyInput): ResidencyAction[] {
  const { models, desired, now } = input;
  const actions: ResidencyAction[] = [];
  const acted = new Set<string>();

  for (const model of models) {
    if (model.state !== "loaded") continue;
    const policy = desired.perModel.get(`${model.engine}:${model.modelId}`);
    if (!policy || policy.mode !== "on_demand") continue;
    if (policy.idleTtlSeconds === undefined || model.lastUsedAt === undefined) continue;
    if (now - model.lastUsedAt > policy.idleTtlSeconds * 1000) {
      actions.push({
        engine: model.engine,
        modelId: model.modelId,
        action: "unloaded",
        reason: "idle-ttl",
      });
      acted.add(`${model.engine}:${model.modelId}`);
    }
  }

  for (const [engine, budget] of desired.budgets) {
    const residents = models.filter(
      (model) =>
        model.engine === engine &&
        RESIDENT_STATES[model.state] &&
        !acted.has(`${model.engine}:${model.modelId}`),
    );
    const overBudget = (residentList: ModelInfo[]): boolean => {
      if (residentList.length > budget.maxModels) return true;
      if (budget.maxBytes === undefined) return false;
      // A byte budget is only enforceable when every resident's size is actually known.
      if (residentList.some((model) => model.sizeBytes === undefined)) return false;
      const total = residentList.reduce((sum, model) => sum + (model.sizeBytes ?? 0), 0);
      return total > budget.maxBytes;
    };
    const evictable = residents
      .filter((model) => {
        if (model.state !== "loaded") return false;
        if (model.lastUsedAt === undefined) return false;
        return desired.perModel.get(`${model.engine}:${model.modelId}`)?.mode !== "manual";
      })
      .sort((a, b) => {
        const byUsed = (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0);
        return byUsed !== 0 ? byUsed : a.modelId.localeCompare(b.modelId);
      });

    const remaining = [...residents];
    for (const candidate of evictable) {
      if (!overBudget(remaining)) break;
      actions.push({ engine, modelId: candidate.modelId, action: "evicted", reason: "budget" });
      acted.add(`${engine}:${candidate.modelId}`);
      const index = remaining.indexOf(candidate);
      if (index >= 0) remaining.splice(index, 1);
    }
  }

  return actions;
}

/**
 * Execute planned actions through the adapters: `loaded` via `load`, `unloaded`/`evicted`
 * via `unload`. An adapter reporting `LOCAL_AI_UNSUPPORTED` skips that action silently into
 * `unsupported` (no fake action is claimed); any other failure propagates as its fixed code.
 * Busy-or-unknown protection is the planner's job — by the time an action exists here, the
 * model was judged safely evictable from reported state.
 */
export async function applyResidency(
  adapters: Record<EngineId, EngineAdapter>,
  actions: ResidencyAction[],
  signal?: AbortSignal,
): Promise<ResidencyApplyResult> {
  const applied: ResidencyAction[] = [];
  const unsupported: ResidencyAction[] = [];
  for (const action of actions) {
    if (signal?.aborted) throw new LocalAiError("LOCAL_AI_FAILED");
    const adapter = adapters[action.engine];
    if (!adapter) {
      unsupported.push(action);
      continue;
    }
    try {
      if (action.action === "loaded") {
        await adapter.load(action.modelId, { signal });
      } else {
        await adapter.unload(action.modelId, { signal });
      }
      applied.push(action);
    } catch (error) {
      if (error instanceof LocalAiError && error.code === "LOCAL_AI_UNSUPPORTED") {
        unsupported.push(action);
        continue;
      }
      throw error instanceof LocalAiError ? error : new LocalAiError("LOCAL_AI_FAILED");
    }
  }
  return { applied, unsupported };
}
