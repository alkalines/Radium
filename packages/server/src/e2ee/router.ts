import { myKeyStatusSchema } from "contracts/e2ee/account";
import { and, eq } from "drizzle-orm";
import { sha256, toBase64Url } from "radium-crypto";

import { e2eeIdentities } from "../db/schema/e2ee";
import { router } from "../trpc/init";
import { sessionProcedure } from "../trpc/procedures";

export const e2eeRouter = router({
  /**
   * Account key status of the signed-in user for the web key manager: whether keys exist and the
   * public keys its fingerprint is computed from. Only the active identity counts; a pending one
   * is promoted by the next sign-in (`loadPayload`). `recoveryWrapperHash` (base64url SHA-256 of
   * the stored recovery wrapper) is what a `setRecoveryWrapper` signature binds.
   */
  myKeyStatus: sessionProcedure.output(myKeyStatusSchema).query(async ({ ctx }) => {
    const [identity] = await ctx.db
      .select({
        keyId: e2eeIdentities.keyId,
        recoveryWrapper: e2eeIdentities.recoveryWrapper,
        encryptionPublicKey: e2eeIdentities.encryptionPublicKey,
        signingPublicKey: e2eeIdentities.signingPublicKey,
      })
      .from(e2eeIdentities)
      .where(and(eq(e2eeIdentities.userId, ctx.identity.id), eq(e2eeIdentities.status, "active")));
    if (!identity) return { state: "none" as const };

    return {
      state: "ready" as const,
      keyId: identity.keyId,
      recoveryWrapperHash: toBase64Url(await sha256(identity.recoveryWrapper)),
      fingerprintInputs: {
        encryptionPublicKey: toBase64Url(identity.encryptionPublicKey),
        signingPublicKey: toBase64Url(identity.signingPublicKey),
      },
    };
  }),
});
