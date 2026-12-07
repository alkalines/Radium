import {
  DEFAULT_PROJECT_NAME,
  DEFAULT_WORKSPACE_NAME,
  normalizeDisplayName,
  sealedNameAad,
  sealedNameContentSchema,
  type SealedName,
  type SealedNameContent,
} from "contracts/workspaces/names";
import { fromBase64Url, openBox, sealBox, toBase64Url, utf8 } from "radium-crypto";
import type { ServerClient } from "@/lib/trpc";
import { getCurrentMemberPublicKey, getMemberKey } from "./workspace-keys";
import { secretGeneration } from "./runtime";
import { keyManager, KeysLockedError } from "./key-manager";

type NameTable = "workspaces" | "projects";

/** Opens a sealed workspace or Project name locally; the plaintext is never cached outside the caller. */
export async function openSealedName(
  sealed: SealedName,
  context: { table: NameTable; record: string; workspace: string },
): Promise<SealedNameContent> {
  if (keyManager.getSnapshot().state !== "unlocked") throw new KeysLockedError();
  const generation = secretGeneration();
  const key = await getMemberKey(context.workspace, sealed.epoch);
  if (key.keyId !== sealed.keyId) throw new Error("Workspace key changed");
  const plaintext = await openBox({
    seed: key.seed,
    box: fromBase64Url(sealed.box),
    aad: sealedNameAad(context.table, context.record, context.workspace),
    pad: "content",
  });
  try {
    if (generation !== secretGeneration() || keyManager.getSnapshot().state !== "unlocked")
      throw new KeysLockedError();
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
    return sealedNameContentSchema.parse(value);
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Seals a name and/or icon to the verified workspace audience and stores it with a compare-and-set
 * against `current`, the sealed name of the row the user edited; the server never receives the
 * plaintext and refuses the write when the row changed meanwhile. The field left out is kept.
 */
export async function setEncryptedName(input: {
  client: ServerClient;
  table: NameTable;
  target: string;
  workspace: string;
  current: SealedName | null;
  name?: string;
  icon?: string;
}): Promise<void> {
  if (keyManager.getSnapshot().state !== "unlocked") throw new KeysLockedError();
  const { table, target, workspace, current } = input;
  const previous = current
    ? await openSealedName(current, { table, record: target, workspace })
    : undefined;
  const icon = input.icon ?? previous?.icon;
  const key = await getCurrentMemberPublicKey(workspace as string);
  if (!key) throw new Error("Set up workspace encryption before editing names");
  const label = table === "workspaces" ? DEFAULT_WORKSPACE_NAME : DEFAULT_PROJECT_NAME;
  const name = normalizeDisplayName(input.name ?? previous?.name ?? label, label);
  const box = await sealBox({
    recipientPublicKey: key.publicKey,
    plaintext: utf8(JSON.stringify({ name, ...(icon !== undefined ? { icon } : {}) })),
    aad: sealedNameAad(table, target, workspace),
    pad: "content",
  });
  const sealed: SealedName = { keyId: key.keyId, epoch: key.epoch, box: toBase64Url(box) };
  if (table === "workspaces") {
    await input.client.workspaces.setName.mutate({ workspace, name: sealed, expected: current });
  } else {
    await input.client.projects.setName.mutate({
      workspace,
      project: target,
      name: sealed,
      expected: current,
    });
  }
}
