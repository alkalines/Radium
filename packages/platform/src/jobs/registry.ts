import type { z } from "zod";

/** What a handler learns about the claim it runs under. */
export interface JobRun {
  jobId: string;
  /** 1 on the first run, then 2, ... counted per claim, so it includes runs that crashed. */
  attempt: number;
}

export interface JobDefinition {
  type: string;
  schema: z.ZodType;
  /**
   * The owning domain's handler, or `undefined` between {@link defineJobType} (producer-side
   * registration) and the owner's {@link defineJob}. A drain with no handler fails and retries
   * like an unknown type, so a rolling deploy may still deliver the job to a newer process.
   */
  handler?: (payload: unknown, run: JobRun) => void | Promise<void>;
  maxAttempts: number;
}

export const DEFAULT_MAX_ATTEMPTS = 8;

const definitions = new Map<string, JobDefinition>();

/**
 * Registers the handler for one job type. Call it at module scope of the domain that owns the
 * job, and import that module from `handlers.ts` so every process that drains jobs (and every
 * process that enqueues them, since `enqueue` validates against the schema) has it registered.
 *
 * `payload` is stored as JSON and validated again against `schema` right before the handler runs,
 * so a schema change deploys safely over rows written by the previous version: keep the schema
 * able to read old payloads until they have drained.
 *
 * **Handlers may run more than once.** A job is retried after a throw, and also after a crash or
 * a stalled process loses its lease, even when the first run did its work. Make the handler
 * idempotent (guard on state read inside its own transaction, or use naturally idempotent
 * writes). A run that outlives the lease (5 minutes by default) can overlap with its own retry.
 *
 * @throws if `type` is already registered; type names are global.
 */
export function defineJob<S extends z.ZodType>(
  type: string,
  schema: S,
  handler: (payload: z.output<S>, run: JobRun) => void | Promise<void>,
  options: { maxAttempts?: number } = {},
): JobDefinition {
  const existing = definitions.get(type);
  if (existing?.handler) throw new Error(`Job type "${type}" is already defined.`);

  // A producer-side {@link defineJobType} may already carry the schema; the owner's handler
  // completes that registration instead of replacing it.
  const definition: JobDefinition = existing ?? {
    type,
    schema,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  };
  definition.handler = handler as JobDefinition["handler"];
  definitions.set(type, definition);
  return definition;
}

/**
 * Registers a job type's payload schema without a handler, for producers that run in
 * processes which must not import the owning domain (package boundaries: the platform
 * enqueues `workspace.member-removed`, the chatroom domain handles it). `enqueue` validates
 * against the schema from this registration; the owner completes it with {@link defineJob}
 * in the host's handler module. Registering a type that already has a handler throws.
 */
export function defineJobType<S extends z.ZodType>(
  type: string,
  schema: S,
  options: { maxAttempts?: number } = {},
): JobDefinition {
  const existing = definitions.get(type);
  if (existing) {
    if (existing.handler) throw new Error(`Job type "${type}" is already defined.`);
    return existing;
  }

  const definition: JobDefinition = {
    type,
    schema,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
  };
  definitions.set(type, definition);
  return definition;
}

export function getJobDefinition(type: string): JobDefinition | undefined {
  return definitions.get(type);
}
