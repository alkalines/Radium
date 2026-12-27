import { CryptoError, encryptionPublicKeyFromSeed, equalBytes } from "radium-crypto";
import {
  chatEpochs,
  dashboardEpochs,
  type EpochKind,
  openWrap,
  type WrapRowWire,
  type WrapWire,
  wrapSeed,
} from "./epoch-keys";
import { bytes, cryptoClient } from "./runtime";
import { getCurrentMemberPublicKey } from "./workspace-keys";

/**
 * After a workspace key rotation, reseals the workspace-wide wraps of chats and dashboards to the
 * current workspace key, so members who join later can open the history. Owner only.
 */
export async function rewrapWorkspace(workspace: string): Promise<void> {
  if (!(await getCurrentMemberPublicKey(workspace))) return;
  const { e2ee, dashboards } = cryptoClient();

  let cursor: string | null = null;
  let done = false;
  while (!done) {
    const page = await e2ee.staleWorkspaceWraps.query({ workspace, cursor });
    const replacements = [];
    for (const wrap of page.page) {
      const state = await e2ee.chatKeys.query({ chatId: wrap.chatId, epoch: wrap.chatEpoch });
      replacements.push(await rewrap(chatEpochs, workspace, wrap, state));
    }
    if (replacements.length > 0) {
      await e2ee.replaceWorkspaceWraps.mutate({ workspace, replacements });
    }
    cursor = page.continueCursor;
    done = page.isDone;
  }

  cursor = null;
  do {
    const page = await dashboards.staleWraps.query({ workspace, cursor });
    const replacements = [];
    for (const wrap of page.page) {
      const state = await dashboards.keys.query({
        dashboard: wrap.dashboard,
        epoch: wrap.chatEpoch,
      });
      replacements.push(await rewrap(dashboardEpochs, workspace, wrap, state));
    }
    if (replacements.length > 0) {
      await dashboards.replaceWraps.mutate({ workspace, replacements });
    }
    cursor = page.continueCursor;
  } while (cursor !== null);
}

async function rewrap(
  kind: EpochKind,
  workspaceId: string,
  stale: WrapRowWire,
  state: { e2eeId: string | null; epochs: { epoch: number; publicKey: string }[] },
): Promise<{ oldWrap: string; wrap: WrapWire }> {
  const { e2eeId } = state;
  const row = state.epochs.find((entry) => entry.epoch === stale.chatEpoch);
  if (stale.recipient !== "workspace" || !e2eeId || !row)
    throw new CryptoError("BAD_ENVELOPE", "Invalid workspace wrap");
  const seed = await openWrap({ kind, workspaceId, e2eeId }, stale);
  try {
    if (!equalBytes(await encryptionPublicKeyFromSeed(seed), bytes(row.publicKey)))
      throw new CryptoError("DECRYPT_FAILED", "Stale wrap mismatch");
    const [wrap] = await wrapSeed({
      kind,
      workspaceId,
      e2eeId,
      epoch: stale.chatEpoch,
      seed,
      audience: { scope: "workspace" },
    });
    return { oldWrap: stale.id, wrap: wrap! };
  } finally {
    seed.fill(0);
  }
}
