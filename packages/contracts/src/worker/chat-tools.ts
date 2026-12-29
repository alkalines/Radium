import { z } from "zod";

/** A Worker capability that can be enabled for a chat or preselected as a workspace default. */
export const chatWorkerToolSchema = z.enum(["read", "edit", "create", "bash"]);

export type ChatWorkerTool = z.infer<typeof chatWorkerToolSchema>;

/** Worker ids: imported Convex ids are not carried (Workers re-enroll), so UUIDv7 strings. */
export const workerIdSchema = z.string().min(1).max(64);

/**
 * Where a chat's Worker tools execute: on the Worker host (path-policy confinement, never a
 * sandbox) or inside a Docker Sandbox on that Worker. Absent means host, so stored selections
 * and in-flight approvals keep their meaning.
 */
export const WORKER_EXECUTION_TARGETS = ["host", "sandbox"] as const;
export const workerExecutionTargetSchema = z.enum(WORKER_EXECUTION_TARGETS);
export type WorkerExecutionTarget = z.infer<typeof workerExecutionTargetSchema>;

/** Accept an absolute POSIX/Windows path without depending on the server host OS. */
export function validChatWorkerDirectory(directory: string): boolean {
  return (
    directory.length <= 4096 &&
    !directory.includes("\0") &&
    /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(directory)
  );
}

/** An absolute directory on a Worker host. */
export const workerDirectorySchema = z
  .string()
  .refine(validChatWorkerDirectory, "Worker directory must be an absolute path on the Worker.");

export const workerSkillScopeSchema = z.enum(["project", "user"]);
export const workerSkillScopesSchema = z
  .array(workerSkillScopeSchema)
  .max(2)
  .refine((scopes) => new Set(scopes).size === scopes.length);

/**
 * The owner's standing permission for the tools of a selection that need no per-call approval
 * (Read): Ed25519 `signature` (base64url, 64 bytes) by identity key `signerKeyId` over
 * `toolGrantStatement` for this chat, the selection's Worker and directory, sorted `tools` and
 * `issuedAt` (ms). Written only by `chats.setWorkerGrant`; every selection change drops it. Workers
 * verify it themselves.
 */
export const chatWorkerGrantSchema = z.object({
  tools: z.array(chatWorkerToolSchema).max(4),
  skillScopes: workerSkillScopesSchema.optional(),
  issuedAt: z.number().int().positive(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  signerKeyId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
});

export type ChatWorkerGrant = z.infer<typeof chatWorkerGrantSchema>;

/**
 * A chat's Worker selection as stored and served. `workerId` is optional so tools can be chosen
 * before a Worker is; dispatch requires one. `directory` is derived server-side (Project folder,
 * then the Worker's reported temp directory) and `grant` is written only by `chats.setWorkerGrant`.
 */
export const chatWorkerSelectionSchema = z.object({
  workerId: workerIdSchema.optional(),
  directory: z.string().optional(),
  tools: z.array(chatWorkerToolSchema).max(4),
  executionTarget: workerExecutionTargetSchema.optional(),
  grant: chatWorkerGrantSchema.optional(),
});

export type ChatWorkerSelection = z.infer<typeof chatWorkerSelectionSchema>;

/** What a client sends to pick a selection: directory and grant are always server-side. */
export const chatWorkerSelectionInputSchema = z.object({
  workerId: workerIdSchema.optional(),
  tools: z
    .array(chatWorkerToolSchema)
    .max(4)
    .refine((tools) => new Set(tools).size === tools.length, "Worker tools must be unique."),
  executionTarget: workerExecutionTargetSchema.optional(),
});

export type ChatWorkerSelectionInput = z.infer<typeof chatWorkerSelectionInputSchema>;

/** A selection that names a Worker, as required before building or dispatching Worker tools. */
export type ChatWorkerTarget = ChatWorkerSelection & { workerId: string };

/** Tools a grant covers: those of a selection that run without a per-call approval signature. */
export function grantedChatWorkerTools(tools: readonly ChatWorkerTool[]): ChatWorkerTool[] {
  return tools.filter((tool) => tool === "read").sort();
}

/** Changing the configured root starts a new native session rather than switching a live one. */
export async function chatWorkerSessionId(chatId: string, directory: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(directory));
  const suffix = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
  return `${chatId}_${suffix}`;
}
