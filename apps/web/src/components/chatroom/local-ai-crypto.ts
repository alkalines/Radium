import type { LocalAiCommandPayload, LocalAiSignedCommand } from "contracts/local-ai/contract";
import { localAiCommandStatement, sealBox, utf8 } from "radium-crypto";

import { signAsUser, trustedWorker } from "@/lib/crypto/workers";
import { wire } from "@/lib/crypto/runtime";

/**
 * Browser side of local-AI management commands: the workspace owner seals the command payload to
 * the Worker's encryption key and signs the sealed bytes, exactly like ACP commands
 * (`acp-crypto.ts`), so the server stores opaque bytes plus routing metadata and the Worker
 * verifies the signature before any engine action. Bytes travel as base64url strings on the
 * wire; the `workers.localAi.queue` input schema parses them back to `Uint8Array` server-side.
 */

/**
 * Seals `command` to the Worker's encryption key (AAD `local_ai_commands`/`""`/clientId/`payload`)
 * and signs it with the owner's identity over `localAiCommandStatement`. `clientId` defaults to a
 * random UUID and is the idempotency/matching key the Worker echoes in its report. Throws
 * `WorkerNotPairedError` when the Worker is not in the verified roster and `KeysLockedError` when
 * the identity is locked, so nothing unsigned is ever produced as a fallback.
 */
export async function signLocalAiCommand(input: {
  workspaceId: string;
  workerId: string;
  command: LocalAiCommandPayload;
  clientId?: string;
}): Promise<LocalAiSignedCommand> {
  const clientId = input.clientId ?? crypto.randomUUID();
  const worker = await trustedWorker(input.workspaceId, input.workerId);
  const payload = await sealBox({
    recipientPublicKey: worker.encryptionPublicKey,
    plaintext: utf8(JSON.stringify({ v: 1, issuedAt: Date.now(), command: input.command })),
    aad: {
      table: "local_ai_commands",
      workspace: input.workspaceId,
      parent: "",
      record: clientId,
      field: "payload",
    },
    pad: "content",
  });
  const { signature, signerKeyId } = await signAsUser(
    localAiCommandStatement({
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      kind: input.command.kind,
      clientId,
      payload,
    }),
  );
  return { clientId, payload: wire(payload), signature: wire(signature), signerKeyId };
}
