import { and, eq } from "drizzle-orm";
import { createCapsule, encodeCapsule, sealWithCapsule, utf8 } from "radium-crypto";

import { e2eeWorkspaceEpochs } from "platform/db/schema/e2ee";
import { workspaces } from "platform/db/schema/workspaces";
import type { Database } from "platform/ports/types";

import type { CaptureSealerFactory } from "./capture";

/**
 * The server's capture sealer: one capsule to the workspace's current owner key per request,
 * with the capsule/AAD binding (`telemetry_capsules`, the request as parent and record) exactly
 * as the pre-extraction capture sealed. `null` when the workspace has no keys yet, so capture
 * stores fingerprints only. `dispose` zeroes the capsule key.
 */
export function createCapsuleCaptureSealer(db: Database): CaptureSealerFactory {
  return async ({ workspaceId, requestId }) => {
    const [target] = await db
      .select({ epoch: e2eeWorkspaceEpochs.epoch, publicKey: e2eeWorkspaceEpochs.ownerPublicKey })
      .from(workspaces)
      .innerJoin(
        e2eeWorkspaceEpochs,
        and(
          eq(e2eeWorkspaceEpochs.workspaceId, workspaces.id),
          eq(e2eeWorkspaceEpochs.epoch, workspaces.keyEpoch),
        ),
      )
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!target) return null;
    const { capsule, capsuleKey } = await createCapsule({
      recipientPublicKey: target.publicKey,
      aad: {
        table: "telemetry_capsules",
        workspace: workspaceId,
        parent: requestId,
        record: requestId,
        field: "capsule",
      },
    });
    const epoch = target.epoch;
    const capsuleBytes = encodeCapsule(capsule);
    const capsuleId = capsule.capsuleId;
    return {
      seal: async (table, record, field, value) => ({
        epoch,
        requestId,
        capsule: capsuleBytes,
        envelope: await sealWithCapsule({
          capsuleKey,
          capsuleId,
          plaintext: utf8(JSON.stringify(value)),
          pad: "content",
          aad: { table, workspace: workspaceId, parent: requestId, record, field },
        }),
      }),
      dispose: () => capsuleKey.fill(0),
    };
  };
}
