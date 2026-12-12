import {
  localAiCommandPayloadSchema,
  type LocalAiCommandPayload,
  type LocalAiErrorCode,
} from "contracts/local-ai/contract";
import { fromBase64Url, localAiCommandStatement, openBox } from "radium-crypto";
import { z } from "zod";

/** Commands older than this are refused as stale; the server erases claimed payloads, so no replay follows. `refresh` is exempt from the age check (see below). */
const COMMAND_WINDOW_MS = 15 * 60_000;
/** Tolerated clock skew of a command's `issuedAt` into the future. */
const COMMAND_SKEW_MS = 5 * 60_000;

/** A refusal with a fixed, content-free code: the host finishes the command failed with it and never acts. */
export class LocalAiRefusal extends Error {
  public constructor(public readonly code: LocalAiErrorCode) {
    super(code);
    this.name = "LocalAiRefusal";
  }
}

/** The slice of `WorkerTrust` verification needs; a seam for tests (`fakeTrust` satisfies it). */
export interface LocalAiTrust {
  readonly workspaceId: string;
  readonly workerId: string;
  verifyUser(input: {
    signerKeyId: string;
    message: Uint8Array;
    signature: Uint8Array;
  }): Promise<{ userId: string; role: "owner" | "member" } | null>;
  encryptionSeed(): Uint8Array;
  claimOnce(name: string, expiresAt: number): Promise<boolean>;
}

/** A claimed command as the server serves it: sealed payload, signature, and the binding facts. */
export interface LocalAiClaimLike {
  commandId: string;
  clientId: string;
  kind: LocalAiCommandPayload["kind"];
  signed: {
    clientId: string;
    payload: string;
    signature: string;
    signerKeyId: string;
  };
}

/** A command that passed signature, role, freshness and replay checks; safe to execute. */
export interface VerifiedLocalAiCommand {
  clientId: string;
  payload: LocalAiCommandPayload;
}

/** The sealed envelope: version, issue time, and the contracts-validated command payload. */
const envelopeSchema = z
  .object({
    v: z.literal(1),
    issuedAt: z.number().int().nonnegative(),
    command: localAiCommandPayloadSchema,
  })
  .strict();

/**
 * Bytes of a base64url field the server served. Malformed text decodes to no bytes, which no
 * signature or box check accepts, so it fails verification like any forged value.
 */
function servedBytes(text: string): Uint8Array {
  try {
    return fromBase64Url(text);
  } catch {
    return new Uint8Array();
  }
}

/**
 * Verify one claimed local-AI command before any engine action: the workspace owner's signature
 * over {@link localAiCommandStatement} (every kind is owner-only), then the sealed envelope under
 * the `local_ai_commands` AAD, its contracts schema and kind, freshness (15-minute window, 5-minute
 * future skew; a queued `refresh` is exempt from the age check so it still runs on reconnect), and
 * the persisted one-shot replay guard.
 * @throws LocalAiRefusal with the fixed code to finish failed with. Trust failures (for example an
 *   unverifiable roster) propagate unchanged: the payload is already single-claim consumed, so the
 *   host finishes those as `LOCAL_AI_FAILED` rather than retrying an impossible re-verification.
 */
export async function verifyLocalAiCommand(
  trust: LocalAiTrust,
  claim: LocalAiClaimLike,
  now: number = Date.now(),
): Promise<VerifiedLocalAiCommand> {
  const signed = claim.signed;
  if (signed.clientId !== claim.clientId) throw new LocalAiRefusal("LOCAL_AI_UNSIGNED");
  const box = servedBytes(signed.payload);
  const signer = await trust.verifyUser({
    signerKeyId: signed.signerKeyId,
    message: localAiCommandStatement({
      workspaceId: trust.workspaceId,
      workerId: trust.workerId,
      kind: claim.kind,
      clientId: claim.clientId,
      payload: box,
    }),
    signature: servedBytes(signed.signature),
  });
  if (!signer) throw new LocalAiRefusal("LOCAL_AI_UNSIGNED");
  if (signer.role !== "owner") throw new LocalAiRefusal("LOCAL_AI_FORBIDDEN");

  const seed = trust.encryptionSeed();
  let plaintext: Uint8Array;
  try {
    plaintext = await openBox({
      seed,
      box,
      aad: {
        table: "local_ai_commands",
        workspace: trust.workspaceId,
        parent: "",
        record: claim.clientId,
        field: "payload",
      },
      pad: "content",
    });
  } catch {
    throw new LocalAiRefusal("LOCAL_AI_UNSIGNED");
  } finally {
    seed.fill(0);
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  } catch {
    throw new LocalAiRefusal("LOCAL_AI_UNSIGNED");
  }
  const envelope = envelopeSchema.safeParse(decoded);
  if (!envelope.success) throw new LocalAiRefusal("LOCAL_AI_UNSIGNED");
  const { issuedAt, command: payload } = envelope.data;
  if (payload.kind !== claim.kind) throw new LocalAiRefusal("LOCAL_AI_UNSIGNED");

  // A queued `refresh` is read-only and idempotent (it only re-scans and reports), so an offline
  // Worker claim still runs on reconnect however old it is; every other kind keeps the age window.
  // The future-skew check and the one-shot replay guard below apply to `refresh` unchanged.
  if (
    issuedAt > now + COMMAND_SKEW_MS ||
    (payload.kind !== "refresh" && now - issuedAt > COMMAND_WINDOW_MS)
  ) {
    throw new LocalAiRefusal("LOCAL_AI_EXPIRED");
  }
  // Persist the replay guard so a re-presented captured command cannot execute twice. The claim
  // outlives the acceptance window by the skew allowance, so an expired-at-boundary replay still
  // reports replayed rather than silently re-running. An aged `refresh` would make the
  // issuedAt-based expiry already past (guard never binds), so anchor its guard at `now`.
  const replayExpiresAt =
    payload.kind === "refresh"
      ? Math.max(issuedAt, now) + COMMAND_WINDOW_MS + COMMAND_SKEW_MS
      : issuedAt + COMMAND_WINDOW_MS + COMMAND_SKEW_MS;
  if (!(await trust.claimOnce(`local-ai-command:${claim.clientId}`, replayExpiresAt))) {
    throw new LocalAiRefusal("LOCAL_AI_REPLAYED");
  }
  return { clientId: claim.clientId, payload };
}
