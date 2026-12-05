import { z } from "zod";

/** Longest owner-selectable retention, in days. */
export const MAX_TELEMETRY_RETENTION_DAYS = 3650;

/**
 * Workspace capture settings (`workspace_settings.telemetry`). Capture is opt-in; content
 * recording is opt-in per direction. Absent means {@link DEFAULT_TELEMETRY_SETTINGS}.
 */
export const telemetrySettingsSchema = z.object({
  enabled: z.boolean(),
  recordInputs: z.boolean(),
  recordOutputs: z.boolean(),
  /** Days to keep captured requests; absent keeps them until deleted. */
  retentionDays: z.number().int().min(1).max(MAX_TELEMETRY_RETENTION_DAYS).optional(),
});

export type TelemetrySettings = z.infer<typeof telemetrySettingsSchema>;

export const DEFAULT_TELEMETRY_SETTINGS: TelemetrySettings = {
  enabled: false,
  recordInputs: false,
  recordOutputs: false,
};
