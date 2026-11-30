import { type SealedName, sealedNameAad } from "contracts/workspaces/names";
import { generateEncryptionKeyPair, sealBox, toBase64Url, utf8 } from "radium-crypto";

const memberKey = generateEncryptionKeyPair();

/**
 * A real sealed name box, as the web client seals it, to a throwaway member key of `epoch`. The
 * server cannot open it; tests only need its shape to be genuine.
 */
export async function sealName(input: {
  table: "workspaces" | "projects";
  record: string;
  workspace: string;
  epoch: number;
  name: string;
}): Promise<SealedName> {
  const box = await sealBox({
    recipientPublicKey: (await memberKey).publicKey,
    plaintext: utf8(JSON.stringify({ name: input.name, icon: "rocket" })),
    aad: sealedNameAad(input.table, input.record, input.workspace),
    pad: "content",
  });
  return {
    keyId: toBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    epoch: input.epoch,
    box: toBase64Url(box),
  };
}
