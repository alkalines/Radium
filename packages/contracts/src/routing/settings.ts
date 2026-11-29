import { z } from "zod";

/**
 * Workspace routing configuration, modeled on CLIProxyAPI's `routing`, `request-retry` and
 * `cooldown` settings. Stored on `workspace_settings.routing`; absent means
 * {@link DEFAULT_ROUTING_SETTINGS}.
 */
export const routingStrategySchema = z.enum(["round-robin", "weighted-round-robin", "fill-first"]);

export type RoutingStrategy = z.infer<typeof routingStrategySchema>;

/** `quota` keeps a binding through transient failures; `any` rebinds on every provider failure. */
export const sessionAffinityRebindSchema = z.enum(["any", "quota"]);

/** Upper bounds keep a misconfigured workspace from holding a request open indefinitely. */
export const ROUTING_LIMITS = {
  maxRequestRetry: 10,
  maxRetryCredentials: 1000,
  /** Owner priorities are bounded so request `order`/`sort` ranks always outrank them. */
  maxPriority: 1_000_000,
  maxRetryIntervalSeconds: 300,
  maxSessionAffinityTtlSeconds: 7 * 24 * 3600,
  maxTransientErrorCooldownSeconds: 24 * 3600,
  maxWeight: 1_000_000,
  maxErrorRules: 32,
  maxErrorRuleMatches: 16,
  maxErrorRuleMatchLength: 512,
} as const;

/**
 * Values outside the documented ranges are rejected instead of clamped, so the stored
 * configuration always matches what the UI shows (replaces Convex `assertValidRoutingSettings`).
 */
export const routingSettingsSchema = z.object({
  strategy: routingStrategySchema,
  /** Bind a conversation to the provider that first served it. */
  sessionAffinity: z.boolean(),
  /** Sliding binding lifetime in seconds. */
  sessionAffinityTtlSeconds: z
    .number()
    .int()
    .min(1)
    .max(ROUTING_LIMITS.maxSessionAffinityTtlSeconds),
  /** Child sessions with a parent reference inherit the parent's provider. */
  sessionAffinitySubagents: z.boolean(),
  sessionAffinityRebindOn: sessionAffinityRebindSchema,
  /** Extra retry rounds after the first round of attempts. */
  requestRetry: z.number().int().min(0).max(ROUTING_LIMITS.maxRequestRetry),
  /** Providers tried per round; 0 means every eligible provider. */
  maxRetryCredentials: z.number().int().min(0).max(ROUTING_LIMITS.maxRetryCredentials),
  /** Longest wait in seconds for a cooldown to end between rounds; 0 never waits. */
  maxRetryIntervalSeconds: z.number().int().min(0).max(ROUTING_LIMITS.maxRetryIntervalSeconds),
  /** Never cool down providers after failures. */
  disableCooling: z.boolean(),
  /** Cooldown for 408/5xx failures; 0 uses 60 seconds, -1 disables transient cooldowns. */
  transientErrorCooldownSeconds: z
    .number()
    .int()
    .min(-1)
    .max(ROUTING_LIMITS.maxTransientErrorCooldownSeconds),
});

export type RoutingSettings = z.infer<typeof routingSettingsSchema>;

export const DEFAULT_ROUTING_SETTINGS: RoutingSettings = {
  strategy: "round-robin",
  sessionAffinity: false,
  sessionAffinityTtlSeconds: 3600,
  sessionAffinitySubagents: true,
  sessionAffinityRebindOn: "any",
  requestRetry: 3,
  maxRetryCredentials: 0,
  maxRetryIntervalSeconds: 30,
  disableCooling: false,
  transientErrorCooldownSeconds: 0,
};
