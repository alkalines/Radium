import type { ChatDeletedPayload } from "chatroom/chats/deletion";
import { fromBase64Url } from "radium-crypto";

import { toBuffer } from "platform/db/bytes";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { notifyWorkers } from "../workers/downlink";
import { queueAcpDeletion, type AcpDeletionSession } from "./commands";

/**
 * Chatroom's `chat.deleted` reaction, owned here (the future agent-runtime package) as an outbox
 * job instead of a direct call from the chat deletion: queue the signed close/delete of the
 * deleted chat's agent session from the payload snapshot, then wake its Worker. Runs in the
 * host's job worker after the deletion commits; the command insert is idempotent per Worker (its
 * `clientId` dedupes), so a retried run queues nothing twice and the index drop is a no-op.
 *
 * Registration is the host composition root's job (`jobs/handlers.ts` wires this factory over
 * the process ports); tests wire it over the test ports instead of the process-wide ones.
 */
export function createChatDeletedHandler(getDb: () => Promise<Database>, getKv: () => Promise<Kv>) {
  return async (payload: ChatDeletedPayload) => {
    const db = await getDb();
    const kv = await getKv();
    const { session, request } = payload;
    const snapshot: AcpDeletionSession = {
      workspaceId: session.workspaceId,
      workerId: session.workerId,
      agentId: session.agentId,
      profile: session.profile,
      backend: session.backend ?? "host",
      cwd: session.cwd,
      sessionId: session.sessionId,
      bindingVersion: session.binding?.version ?? null,
      bindingScope: session.binding?.scope ?? null,
      bindingMembers: session.binding?.members ?? null,
      bindingSignerKeyId: session.binding?.signerKeyId ?? null,
      bindingSignature: session.binding ? toBuffer(fromBase64Url(session.binding.signature)) : null,
      sessionProofKind: session.sessionProof?.kind ?? null,
      sessionProofSignerKeyId:
        session.sessionProof?.kind === "import" ? session.sessionProof.signerKeyId : null,
      sessionProofSignature: session.sessionProof
        ? toBuffer(fromBase64Url(session.sessionProof.signature))
        : null,
    };
    const worker = await db.transaction(async (tx) =>
      queueAcpDeletion(tx, {
        chat: payload.chat,
        session: snapshot,
        byUserId: payload.byUserId,
        request: {
          deleteInAgent: request.deleteInAgent,
          signed: {
            clientId: request.signed.clientId,
            payload: fromBase64Url(request.signed.payload),
            signature: fromBase64Url(request.signed.signature),
            signerKeyId: request.signed.signerKeyId,
          },
        },
      }),
    );
    if (worker) await notifyWorkers(kv, [worker], "acp-commands");
  };
}
