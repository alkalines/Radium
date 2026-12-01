import { TRPCError } from "@trpc/server";
import {
  bytesField,
  decodeExactBytes,
  DEVICE_RECOVERY_SLOT_BYTES,
  DEVICE_RECOVERY_TTL_MS,
  keyIdSchema,
  myKeyStatusSchema,
} from "contracts/e2ee/account";
import { and, eq } from "drizzle-orm";
import {
  AMK_WRAPPER_BYTES,
  fromBase64Url,
  recoveryWrapperStatement,
  sha256,
  SIGNATURE_BYTES,
  toBase64Url,
  verify,
} from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "../db/bytes";
import { e2eeIdentities } from "../db/schema/e2ee";
import { defineScript } from "../ports/kv";
import { rateLimit } from "../rate-limit/middleware";
import { publicProcedure } from "../trpc/init";
import type { Context } from "../trpc/context";
import { sessionProcedure } from "../trpc/procedures";

/** A device-recovery slot id: 32 bytes of HKDF output, kept as its canonical base64url text. */
const slotIdSchema = z
  .string()
  .max(64)
  .refine((text) => decodeExactBytes(text, DEVICE_RECOVERY_SLOT_BYTES) !== null, "invalid slot");

/*
 * Password reset through another device where the user is still unlocked (docs/E2EE/
 * Authentication.md "Flows"). The resetting page derives the slot id and a wrapping key from a
 * 16-byte secret shown only on its screen; the unlocked device, given the secret's words, offers
 * the AMK wrapped under that key in the slot; the resetting page takes it once. The server only
 * relays ciphertext: the slot id is a 256-bit HKDF output, unguessable and useless for opening
 * the offer.
 *
 * Offers are ephemeral and live in Valkey (`e2ee:recovery:{slot}` = `{userId}\n{sealedAmk}`) with
 * the offer's lifetime as TTL, so expiry needs no sweep and a take is one `GETDEL`.
 */

function recoveryKey(slotId: string) {
  return `e2ee:recovery:${slotId}`;
}

/**
 * Stores an offer unless the slot holds another user's offer. KEYS: slot key. ARGV: user id,
 * value, TTL ms. Returns 1 when stored, 0 when the slot is taken.
 */
const offerScript = defineScript(`
  local current = redis.call("GET", KEYS[1])
  if current and string.sub(current, 1, #ARGV[1] + 1) ~= ARGV[1] .. "\\n" then
    return 0
  end
  redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[3])
  return 1
`);

export const accountProcedures = {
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

  /**
   * Replaces the recovery-key wrapper of the caller's active identity after the client regenerated
   * the recovery key. The wrapper is an AMK envelope the server cannot open or check beyond its
   * length; the old recovery key stops working once this commits.
   *
   * `signature` is the identity's signature over `recoveryWrapperStatement`, binding the new
   * wrapper to the SHA-256 of the one it replaces: a session alone (a stolen cookie) cannot
   * overwrite the recovery factor, and a captured request cannot be replayed once the wrapper has
   * changed. The `UPDATE` is a compare-and-set on that wrapper, so a concurrent replacement fails
   * instead of being overwritten.
   */
  setRecoveryWrapper: sessionProcedure
    .input(
      z.object({
        keyId: keyIdSchema,
        recoveryWrapper: bytesField(AMK_WRAPPER_BYTES),
        signature: bytesField(SIGNATURE_BYTES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const invalid = () =>
        new TRPCError({ code: "BAD_REQUEST", message: "Invalid recovery wrapper." });
      const [identity] = await ctx.db
        .select({
          id: e2eeIdentities.id,
          signingPublicKey: e2eeIdentities.signingPublicKey,
          recoveryWrapper: e2eeIdentities.recoveryWrapper,
        })
        .from(e2eeIdentities)
        .where(
          and(
            eq(e2eeIdentities.keyId, input.keyId),
            eq(e2eeIdentities.userId, ctx.identity.id),
            eq(e2eeIdentities.status, "active"),
          ),
        );
      if (!identity) throw invalid();

      const statement = recoveryWrapperStatement({
        userId: ctx.identity.id,
        keyId: input.keyId,
        wrapper: input.recoveryWrapper,
        previousWrapperHash: await sha256(identity.recoveryWrapper),
      });
      if (!(await verify(identity.signingPublicKey, statement, input.signature))) throw invalid();

      const updated = await ctx.db
        .update(e2eeIdentities)
        .set({ recoveryWrapper: toBuffer(input.recoveryWrapper) })
        .where(
          and(
            eq(e2eeIdentities.id, identity.id),
            eq(e2eeIdentities.status, "active"),
            eq(e2eeIdentities.recoveryWrapper, identity.recoveryWrapper),
          ),
        )
        .returning({ id: e2eeIdentities.id });
      if (updated.length === 0) throw invalid();
    }),

  /**
   * The signed-in (unlocked) device offers its wrapped AMK for one slot, valid for
   * {@link DEVICE_RECOVERY_TTL_MS}. Offering the same slot again replaces the earlier offer; a
   * slot offered by another user is refused instead of overwritten.
   */
  offerDeviceRecovery: sessionProcedure
    .input(z.object({ slotId: slotIdSchema, sealedAmk: bytesField(AMK_WRAPPER_BYTES) }))
    .use(rateLimit("offerDeviceRecovery", ({ ctx }) => ctx.identity.id))
    .mutation(async ({ ctx, input }) => {
      const stored = await ctx.kv.eval(
        offerScript,
        [recoveryKey(input.slotId)],
        [
          ctx.identity.id,
          `${ctx.identity.id}\n${toBase64Url(input.sealedAmk)}`,
          String(DEVICE_RECOVERY_TTL_MS),
        ],
      );
      if (Number(stored) !== 1) {
        throw new TRPCError({ code: "CONFLICT", message: "Device recovery slot is taken." });
      }
    }),

  /**
   * Takes the offer of a slot, if any. The resetting page has no session, so knowing the slot id
   * is the only authorization (see above). Single use: the offer is deleted as it is read.
   * Rate-limited per client address, or per slot when the address is unknown.
   *
   * @returns the wrapped AMK (base64url), or `null` while nothing (unexpired) was offered.
   */
  takeDeviceRecovery: publicProcedure
    .input(z.object({ slotId: slotIdSchema }))
    .use(
      rateLimit(
        "takeDeviceRecovery",
        ({ ctx, input }: { ctx: Context; input: { slotId: string } }) =>
          ctx.clientAddress ? `ip:${ctx.clientAddress}` : `slot:${input.slotId}`,
      ),
    )
    .output(z.object({ sealedAmk: z.string() }).nullable())
    .mutation(async ({ ctx, input }) => {
      const value = (await ctx.kv.command("GETDEL", [recoveryKey(input.slotId)])) as
        | string
        | null;
      if (!value) return null;
      const sealedAmk = value.slice(value.indexOf("\n") + 1);
      // Stored by `offerDeviceRecovery` after validation; decode only to fail closed on corruption.
      if (fromBase64Url(sealedAmk).length !== AMK_WRAPPER_BYTES) return null;
      return { sealedAmk };
    }),
};
