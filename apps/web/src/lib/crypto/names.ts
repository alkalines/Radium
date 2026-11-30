import type { Id } from "backend/convex/_generated/dataModel";
import {
  DEFAULT_PROJECT_NAME,
  DEFAULT_WORKSPACE_NAME,
  normalizeDisplayName,
  sealedNameAad,
  sealedNameContentSchema,
  type SealedName,
  type SealedNameContent,
} from "contracts/workspaces/names";
import { fromBase64Url, sealBox, toBase64Url, utf8 } from "radium-crypto";
import type { ServerClient } from "@/lib/trpc";
import { getCurrentMemberPublicKey } from "./workspace-keys";
import { buffer } from "./runtime";
import { keyManager, KeysLockedError } from "./key-manager";
import { openLegacyContent } from "./legacy-content";

type NameTable = "workspaces" | "projects";

/** Opens a sealed workspace or Project name locally; the plaintext is never cached outside the caller. */
export async function openSealedName(
  sealed: SealedName,
  context: { table: NameTable; record: string; workspace: string },
): Promise<SealedNameContent> {
  const value = await openLegacyContent(
    { kind: "workspace_member", keyId: sealed.keyId, epoch: sealed.epoch, box: buffer(fromBase64Url(sealed.box)) },
    // The key rings still key workspaces by their Convex ID type until workspace keys move (T7).
    { table: context.table, record: context.record, workspace: context.workspace as Id<"workspaces"> },
  );
  return sealedNameContentSchema.parse(value);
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
  const previous = current ? await openSealedName(current, { table, record: target, workspace }) : undefined;
  const icon = input.icon ?? previous?.icon;
  const key = await getCurrentMemberPublicKey(workspace as Id<"workspaces">);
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
    await input.client.projects.setName.mutate({ workspace, project: target, name: sealed, expected: current });
  }
}
