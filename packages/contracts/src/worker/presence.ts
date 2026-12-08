import { z } from "zod";

/**
 * Worker presence timing shared by the Worker heartbeat, the server and web. Presence is advisory
 * display state: it never grants or blocks execution, which dispatch authorizes separately.
 */

/** Fixed reasons a Worker may report for sandbox unavailability; never free text (paths leak). */
export const SANDBOX_REASONS = [
  "sandbox_unavailable",
  "sandbox_too_old",
  "sandbox_create_failed",
  "sandbox_command_missing",
  "sandbox_binding_unavailable",
  "sandbox_kit_unconfigured",
] as const;
export const sandboxReasonSchema = z.enum(SANDBOX_REASONS);
export type SandboxReason = z.infer<typeof sandboxReasonSchema>;

/**
 * Docker Sandboxes (`sbx`) capability as one Worker reports it beside presence/agent reports.
 * `available` requires a supported `sbx` version; `kit` names the native-harness kit in effect
 * (built-in default when absent). Absent capability object = older Worker = unavailable.
 */
export const workerSandboxCapabilitySchema = z.object({
  available: z.boolean(),
  version: z.string().max(64).optional(),
  kit: z.string().max(256).optional(),
  reason: sandboxReasonSchema.optional(),
});
export type WorkerSandboxCapability = z.infer<typeof workerSandboxCapabilitySchema>;

/** How often a connected Worker reports presence and its temp directory. */
export const WORKER_HEARTBEAT_INTERVAL_MS = 20_000;

/** A Worker counts as online when its last report is at most this old (three missed beats). */
export const WORKER_ONLINE_WINDOW_MS = 60_000;

/** Whether a Worker that last reported at `lastSeenAt` is online at `now` (both epoch ms). */
export function isWorkerOnline(lastSeenAt: number | null | undefined, now: number): boolean {
  return (
    lastSeenAt !== undefined && lastSeenAt !== null && now - lastSeenAt <= WORKER_ONLINE_WINDOW_MS
  );
}
