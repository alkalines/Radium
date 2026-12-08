import {
  acpBackendSchema,
  acpProfileSchema,
  acpSignedCommandInputSchema,
} from "contracts/acp/contract";
import { chatScopeSchema } from "contracts/chatroom/chat";
import { defineJobType } from "platform/jobs/registry";
import { z } from "zod";

/**
 * Outbox reactions to a chat deletion, registered producer-side by chatroom (the pattern
 * `workspace.member-removed` uses): the deletion transaction enqueues, the owning domain's
 * handler completes the registration in the host's handlers module. Job payloads are JSON, so
 * sealed/signed bytes travel as base64url strings and the handlers decode them.
 */

/** What a chat deletion asks of the agent: close the session, or delete it in the agent too. */
export const acpDeletionInput = z.object({
  deleteInAgent: z.boolean(),
  /** The deleter's signed `close` or `delete` command (statement chat: the deleted chat). */
  signed: acpSignedCommandInputSchema,
});

export type AcpDeletionInput = z.output<typeof acpDeletionInput>;

/** A signed command as the job payload carries it: bytes as base64url text. */
const signedCommandWireSchema = z.object({
  clientId: z.string(),
  payload: z.string(),
  signature: z.string(),
  signerKeyId: z.string(),
});

/** The session's signed audience binding as stored, or `null` before the first. */
const bindingSnapshotSchema = z
  .object({
    version: z.number(),
    scope: chatScopeSchema,
    members: z.array(z.string()),
    signerKeyId: z.string(),
    signature: z.string(),
  })
  .nullable();

/** Who bound the session id, as stored; the Worker verifies it before reopening authority. */
const sessionProofSnapshotSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("worker"), signature: z.string() }),
    z.object({ kind: z.literal("import"), signerKeyId: z.string(), signature: z.string() }),
  ])
  .nullable();

/**
 * `chat.deleted`: an ACP chat was deleted (its session row cascaded with it), so the snapshot
 * below is all the agent-runtime handler needs to queue the signed close/delete for the Worker
 * and wake it. A missing session id, binding or proof queues nothing, as the inline path did.
 */
export const CHAT_DELETED_JOB = "chat.deleted";

export const chatDeletedPayloadSchema = z.object({
  workspaceId: z.string(),
  chat: z.object({ id: z.string(), e2eeId: z.string(), userId: z.string() }),
  byUserId: z.string(),
  request: z.object({ deleteInAgent: z.boolean(), signed: signedCommandWireSchema }),
  session: z.object({
    workspaceId: z.string(),
    workerId: z.string(),
    agentId: z.string(),
    profile: acpProfileSchema,
    backend: acpBackendSchema.optional(),
    cwd: z.string(),
    sessionId: z.string().nullable(),
    binding: bindingSnapshotSchema,
    sessionProof: sessionProofSnapshotSchema,
  }),
});

export type ChatDeletedPayload = z.output<typeof chatDeletedPayloadSchema>;

defineJobType(CHAT_DELETED_JOB, chatDeletedPayloadSchema);

/**
 * `telemetry:gc`: collect one workspace's unreferenced telemetry nodes and blobs. The
 * observability domain owns the handler (and the identical payload schema); chatroom only
 * enqueues it in the deletion transaction, as it enqueued `workspace.member-removed`'s kin.
 */
export const TELEMETRY_GC_JOB = "telemetry:gc";

export const telemetryGcPayloadSchema = z.object({ workspaceId: z.string() });

defineJobType(TELEMETRY_GC_JOB, telemetryGcPayloadSchema);
