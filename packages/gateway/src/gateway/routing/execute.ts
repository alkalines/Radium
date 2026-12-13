import type { LimitObservation } from "contracts/limits/meters";

import type { GatewayDeps } from "../../deps";
import { createRoutedProvider, type RoutedProvider } from "../connector";
import { routableCandidateId } from "../routable";
import { readCredentialValues } from "../credentials";
import { recordAttemptLimits } from "../../limits/store";
import {
  boundedMessage,
  decideFailure,
  type FailureDecision,
  type UpstreamFailure,
} from "./failures";
import type { RoutingSession } from "./session";
import {
  pickTarget,
  reportAttempt,
  targetKey,
  type AttemptReport,
  type RoutableTarget,
  type RoutingPlan,
} from "./state";

/** One routed request: the resolved plan plus the request's session and abort signal. */
export type RoutingRequest = {
  plan: RoutingPlan;
  session?: RoutingSession;
  signal?: AbortSignal | null;
};

/**
 * Result of one attempt. An attempt succeeds once the provider has produced its first payload;
 * failures before that point may fail over to another provider.
 */
export type AttemptOutcome<T> = { ok: true; value: T } | { ok: false; failure: UpstreamFailure };

/** A committed attempt plus a hook for failures that arrive after output started. */
export type RoutedResult<T> = {
  value: T;
  provider: RoutedProvider;
  /** Record a mid-stream failure for cooldown and session state; never retried. */
  reportLateFailure: (failure: UpstreamFailure) => Promise<void>;
};

/**
 * Routing gave up; `status` and `retryAfterMs` describe the last observed failure.
 * `canFallbackModel` is true only when every attempt for the model failed with a
 * continue-decision failure before any output: the shared pipeline may then try the
 * next listed model. Stop rules, invalid requests, aborts and emitted output are false.
 */
export class RoutingError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
    readonly provider?: string,
    readonly upstreamCode?: string | number,
    readonly upstreamType?: string,
    readonly canFallbackModel: boolean = false,
  ) {
    super(message);
    this.name = "RoutingError";
  }
}

/**
 * Whether exhausted attempts for one model may fall through to the next listed model.
 * Only failures the routing policy would fail over from (`continue`) qualify, and never
 * after an abort or emitted output; `stop` decisions already cover error-rule stops,
 * invalid requests and committed streams, and the explicit guards cover error rules
 * that would otherwise override them.
 */
export function modelFallbackEligible(
  failure: UpstreamFailure,
  decision: FailureDecision,
): boolean {
  return failure.kind !== "aborted" && !failure.outputStarted && decision.action === "continue";
}

/** CLIProxyAPI waits at least this long before re-trying a provider that just returned 429. */
const MIN_RATE_LIMIT_RETRY_WAIT_MS = 10_000;
const MAX_RETRY_JITTER_MS = 2_000;

/**
 * Run `attempt` against routed provider credentials until one succeeds, following CLIProxyAPI's
 * retry model: each round tries untried credentials (up to `maxRetryCredentials`); after a round
 * that ended on a retryable failure, or with every credential cooling, wait for the soonest
 * cooldown if it ends within `maxRetryIntervalSeconds`, for at most `requestRetry` extra rounds.
 * Error-rule `stop`, request-invalid errors, failures after output started, and aborts end routing
 * immediately. Every attempt outcome is reported for cooldown, session-affinity and usage-limit
 * state; those writes are advisory and never fail the request.
 *
 * Only the chosen credential is decrypted. A credential that cannot be decrypted or has no API
 * key fails like an upstream 401, cooling it down so the owner sees it.
 */
export async function routeWithFailover<T>(
  deps: GatewayDeps,
  request: RoutingRequest,
  attempt: (provider: RoutedProvider) => Promise<AttemptOutcome<T>>,
): Promise<RoutedResult<T>> {
  const { settings } = request.plan;
  let lastFailure:
    | {
        failure: UpstreamFailure;
        decision: FailureDecision;
        provider: string;
        /** Cooling was disabled for the failed candidate at workspace or provider level. */
        coolingDisabled: boolean;
      }
    | undefined;
  let unavailable: { retryAfterMs: number; message: string } | undefined;

  for (let round = 0; ; round++) {
    const tried = new Set<string>();
    unavailable = undefined;

    while (settings.maxRetryCredentials === 0 || tried.size < settings.maxRetryCredentials) {
      const pick = await pickTarget(deps.kv, request.plan, {
        session: request.session,
        excluded: tried,
      });
      if (!pick.ok) {
        unavailable = pick;
        break;
      }

      const target = pick.target;
      tried.add(targetKey(routableCandidateId(target), target.credential.id));
      const dispatchedAt = Date.now();
      let routed: RoutedProvider | undefined;
      // Meters the attempt's upstream responses carried so far; each report takes them once.
      const report = (outcome: AttemptReport) =>
        reportOutcome(deps, request, target, outcome, dispatchedAt, routed?.limits?.take());

      let outcome: AttemptOutcome<T> | undefined;
      try {
        const values = await readCredentialValues(
          { db: deps.store.db, secrets: deps.secrets },
          {
            workspaceId: request.plan.workspaceId,
            provider: target.slug,
            secretName: target.credential.secretName,
          },
        );
        routed = createRoutedProvider(deps, target, values);
      } catch (error) {
        const message = boundedMessage(error instanceof Error ? error.message : String(error));
        outcome = {
          ok: false,
          failure: { kind: "http", status: 401, message, outputStarted: false },
        };
      }
      outcome ??= await attempt(routed!);

      if (outcome.ok) {
        await report({ type: "success" });
        return {
          value: outcome.value,
          provider: routed!,
          reportLateFailure: async (failure) => {
            const decision = decideFailure(failure, target.routing.errorRules, Date.now());
            await report(failureReport(failure, decision));
          },
        };
      }

      const failure = outcome.failure;
      const decision = decideFailure(failure, target.routing.errorRules, Date.now());
      await report(failureReport(failure, decision));
      lastFailure = {
        failure,
        decision,
        provider: target.slug,
        coolingDisabled: settings.disableCooling || target.routing.disableCooling,
      };

      if (failure.kind === "aborted" || request.signal?.aborted) {
        throw request.signal?.reason ?? new DOMException("Request aborted.", "AbortError");
      }
      if (decision.action === "stop") throw routingErrorFrom(lastFailure);
    }

    if (round >= settings.requestRetry) break;

    // Another round helps only after a retryable failure, or when providers are merely cooling.
    const retryable = lastFailure ? lastFailure.decision.retryRound : unavailable !== undefined;
    if (!retryable) break;

    let waitMs = unavailable?.retryAfterMs ?? 0;
    // With cooling enabled (workspace and provider level), a provider that just returned 429 is
    // excluded by its cooldown already; mirror state.ts so either disable level waits instead.
    if (lastFailure?.failure.status === 429 && lastFailure.coolingDisabled) {
      waitMs = Math.max(waitMs, MIN_RATE_LIMIT_RETRY_WAIT_MS);
    }
    if (waitMs > 0) {
      const maxWaitMs = settings.maxRetryIntervalSeconds * 1000;
      if (waitMs > maxWaitMs) break;
      const jitter = Math.random() * Math.min(waitMs / 4, MAX_RETRY_JITTER_MS);
      await sleep(Math.min(waitMs + jitter, maxWaitMs), request.signal);
    }
  }

  if (lastFailure) throw routingErrorFrom(lastFailure);
  throw new RoutingError(
    unavailable?.message ?? "No provider is available.",
    429,
    unavailable?.retryAfterMs,
    undefined,
    undefined,
    undefined,
    true,
  );
}

function failureReport(failure: UpstreamFailure, decision: FailureDecision): AttemptReport {
  return {
    type: "failure",
    reason: decision.reason,
    retryAfterMs: decision.retryAfterMs,
    credentialScope: decision.credentialScope,
    forceCooldown: decision.forceCooldown,
    rebindOnQuota: decision.rebindOnQuota,
    status: failure.status,
    message: boundedMessage(failure.message),
  };
}

async function reportOutcome(
  deps: GatewayDeps,
  request: RoutingRequest,
  target: RoutableTarget,
  outcome: AttemptReport,
  dispatchedAt: number,
  observation: LimitObservation | undefined,
) {
  // Routing and limit state are advisory; a failed write must not fail the request itself.
  await Promise.all([
    reportAttempt(deps.kv, request.plan, {
      target,
      dispatchedAt,
      session: request.session,
      outcome,
    }).catch((error: unknown) =>
      console.error("Failed to record routing outcome", { provider: target.slug, error }),
    ),
    recordAttemptLimits(
      deps.store.db,
      {
        workspaceId: request.plan.workspaceId,
        provider: target.slug,
        credentialId: target.credential.id,
        observation,
        outcome:
          outcome.type === "success"
            ? outcome
            : {
                type: "failure",
                status: outcome.status,
                reason: outcome.reason,
                message: outcome.message,
              },
      },
      deps.notify,
    ).catch((error: unknown) =>
      console.error("Failed to record usage limits", { provider: target.slug, error }),
    ),
  ]);
}

function routingErrorFrom(last: {
  failure: UpstreamFailure;
  decision: FailureDecision;
  provider: string;
}) {
  const status = last.failure.status ?? (last.failure.kind === "empty_stream" ? 502 : 503);
  return new RoutingError(
    last.failure.message,
    status,
    last.decision.retryAfterMs,
    last.provider,
    last.failure.code,
    last.failure.type,
    modelFallbackEligible(last.failure, last.decision),
  );
}

function sleep(ms: number, signal?: AbortSignal | null) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    reject(signal.reason);
    return promise;
  }
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal?.reason);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}
