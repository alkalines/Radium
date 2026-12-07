import { z } from "zod";

/**
 * Workspace usage-limit alert thresholds (`workspace_settings.limits`); absent means
 * {@link DEFAULT_LIMIT_SETTINGS}. The refinement replaces Convex `assertValidLimitSettings`.
 */
export const limitSettingsSchema = z
  .object({
    /** Percent used at which a meter raises a low alert. */
    warnPercent: z.number(),
    /** Percent used at which a meter raises a critical alert. */
    criticalPercent: z.number(),
    /** USD balance under which a remaining-only USD meter alerts. */
    lowBalance: z.number().min(0),
  })
  .refine(
    (settings) =>
      settings.warnPercent > 0 &&
      settings.warnPercent < settings.criticalPercent &&
      settings.criticalPercent <= 100,
    { message: "Thresholds must satisfy 0 < warning < critical ≤ 100." },
  );

export type LimitSettings = z.infer<typeof limitSettingsSchema>;

export const DEFAULT_LIMIT_SETTINGS: LimitSettings = {
  warnPercent: 80,
  criticalPercent: 95,
  lowBalance: 5,
};
