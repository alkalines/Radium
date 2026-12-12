import type {
  AcpCommandPayload,
  AcpFrameWire,
  AcpInteractionAnswer,
  AcpInteractionRequest,
  AcpSignedBinding,
  AcpSignedCommand,
  AcpStreamCapsule,
} from "contracts/acp/contract";
import type { AcpFrame } from "contracts/acp/fold";
import {
  acpAnswerStatement,
  acpBindingStatement,
  acpCommandStatement,
  CryptoError,
  decodeCapsule,
  openBox,
  openCapsule,
  openWithCapsule,
  sealBox,
  utf8,
  verify,
  workerObjectStatement,
  type ChatScopeName,
} from "radium-crypto";
import { openChatSeed } from "@/lib/crypto/chat-keys";
import { bytes, cryptoClient, currentUserId, onSecretsCleared, wire } from "@/lib/crypto/runtime";
import { signAsUser, trustedWorker, WorkerNotPairedError } from "@/lib/crypto/workers";
import { getOwnerKey } from "@/lib/crypto/workspace-keys";

/**
 * Browser side of ACP end-to-end encryption (`docs/deprecated/E2EE/Data.md#acp`): signed and sealed commands,
 * bindings and answers going to a paired Worker, and verified decryption of what the Worker wrote.
 * The server only relays these objects; nothing here trusts it to have authored any of them. Bytes
 * travel as base64url strings.
 */

/** A chat's public identifiers: where its sealed ACP objects live and which Worker signs them. */
export type AcpChatContext = {
  chatId: string;
  workspaceId: string;
  e2eeId: string;
  /** The Worker that runs the chat's agent session (`acp.session` `workerId`). */
  workerId: string;
};

/** A sealed box as the server serves it. */
type SealedBox = { epoch: number; box: string };

/** An owner's import proof as `acp.publishBinding` takes it. */
export type AcpImportProof = { signerKeyId: string; signature: string };

const decoder = new TextDecoder("utf-8", { fatal: true });
const frameKeys = new Map<string, Promise<Uint8Array>>();

onSecretsCleared(() => {
  for (const key of frameKeys.values()) void key.then((value) => value.fill(0)).catch(() => {});
  frameKeys.clear();
});

/**
 * Seals `command` to the Worker's encryption key and signs it with the user's identity. `chatId` is
 * `""` for agent-level commands and the deleted chat's ID for `close`/`delete`. Throws
 * `WorkerNotPairedError` when the Worker is not in the verified roster and `KeysLockedError` when
 * the identity is locked, so nothing unsigned is ever produced as a fallback. `clientId` defaults
 * to a random UUID; `acp.requestHistory` needs its `history:<chatId>:<epoch>:<before>:` prefix.
 */
export async function signAcpCommand(input: {
  workspaceId: string;
  workerId: string;
  chatId: string;
  command: AcpCommandPayload;
  clientId?: string;
}): Promise<AcpSignedCommand> {
  const clientId = input.clientId ?? crypto.randomUUID();
  const worker = await trustedWorker(input.workspaceId, input.workerId);
  const payload = await sealBox({
    recipientPublicKey: worker.encryptionPublicKey,
    plaintext: utf8(JSON.stringify({ v: 1, issuedAt: Date.now(), command: input.command })),
    aad: {
      table: "acp_commands",
      workspace: input.workspaceId,
      parent: input.chatId,
      record: clientId,
      field: "payload",
    },
    pad: "content",
  });
  const { signature, signerKeyId } = await signAsUser(
    acpCommandStatement({
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      chatId: input.chatId,
      kind: input.command.kind,
      clientId,
      payload,
    }),
  );
  return { clientId, payload: wire(payload), signature: wire(signature), signerKeyId };
}

/** Signs one command per Worker for an agent-level action; Workers outside the roster are skipped. */
export async function signAgentCommands(input: {
  workspaceId: string;
  workers: readonly string[];
  command: AcpCommandPayload;
}): Promise<Array<AcpSignedCommand & { workerId: string }>> {
  const signed: Array<AcpSignedCommand & { workerId: string }> = [];
  for (const workerId of input.workers) {
    try {
      const command = await signAcpCommand({
        workspaceId: input.workspaceId,
        workerId,
        chatId: "",
        command: input.command,
      });
      signed.push({ ...command, workerId });
    } catch (error) {
      if (!(error instanceof WorkerNotPairedError)) throw error;
    }
  }
  return signed;
}

/** Everything `acpBindingStatement` covers, except the signature. */
export type AcpBindingInput = {
  workspaceId: string;
  chatId: string;
  e2eeId: string;
  workerId: string;
  agentId: string;
  profile: string;
  /** Signed only for the sandbox backend; absent/host bindings keep their legacy statement. */
  backend?: string;
  cwd: string;
  scope: ChatScopeName;
  /** The picked members of a shared chat (the creator excluded); empty otherwise. */
  members: string[];
  version: number;
};

/** The current user, who must be the chat's creator, signs the chat's binding. */
export async function signAcpBinding(input: AcpBindingInput): Promise<AcpSignedBinding> {
  const { signature, signerKeyId } = await signAsUser(
    acpBindingStatement({
      workspaceId: input.workspaceId,
      chatId: input.chatId,
      chatE2eeId: input.e2eeId,
      creatorUserId: currentUserId(),
      workerId: input.workerId,
      agentId: input.agentId,
      profile: input.profile,
      backend: input.backend,
      cwd: input.cwd,
      scope: input.scope,
      members: input.members,
      version: input.version,
    }),
  );
  return {
    version: input.version,
    scope: input.scope,
    members: input.members,
    signerKeyId,
    signature: wire(signature),
  };
}

/**
 * The owner's proof that they bound an indexed agent session to a chat Radium created for it
 * (`acp.openSession`): their signature over an `import` command statement for that session.
 */
export async function signImportProof(input: {
  workspaceId: string;
  workerId: string;
  chatId: string;
  agentId: string;
  sessionId: string;
}): Promise<AcpImportProof> {
  const { signature, signerKeyId } = await signAsUser(
    acpCommandStatement({
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      chatId: input.chatId,
      kind: "import",
      clientId: input.sessionId,
      payload: utf8(input.agentId),
    }),
  );
  return { signerKeyId, signature: wire(signature) };
}

/**
 * Signs and publishes a chat's binding (`acp.publishBinding`) using the session fields the server
 * holds, which are exactly what the signature must cover. Creator-only; `version` is the stored
 * version plus one (1 right after `acp.createSession`/`acp.openSession`). The server answers
 * `CONFLICT` when the binding changed meanwhile.
 */
export async function publishAcpBinding(input: {
  chatId: string;
  e2eeId: string;
  scope: ChatScopeName;
  members: string[];
  version: number;
  importProof?: AcpImportProof;
}): Promise<AcpSignedBinding> {
  const client = cryptoClient();
  const session = await client.acp.session.query({ chatId: input.chatId });
  const binding = await signAcpBinding({
    workspaceId: session.workspace,
    chatId: input.chatId,
    e2eeId: input.e2eeId,
    workerId: session.workerId,
    agentId: session.agentId,
    profile: session.profile,
    backend: session.backend,
    cwd: session.cwd,
    scope: input.scope,
    members: input.members,
    version: input.version,
  });
  await client.acp.publishBinding.mutate({
    chatId: input.chatId,
    binding,
    ...(input.importProof ? { importProof: input.importProof } : {}),
  });
  return binding;
}

/**
 * Binds a chat that has keys but no binding yet (its creation stopped before `publishBinding`, or
 * an opened index entry): signs and publishes the next binding version for the chat's current
 * audience. Does nothing for anyone but the creator. A chat already bound to an agent session
 * (`sessionId`) that no Worker proved also needs the owner's import proof; `authorizeSession`
 * signs it, so call it only on the owner's explicit confirmation: the stored session ID is server
 * data until the owner vouches for it.
 */
export async function repairAcpBinding(
  chatId: string,
  options: { authorizeSession?: boolean } = {},
): Promise<void> {
  const client = cryptoClient();
  const state = await client.e2ee.chatKeys.query({ chatId });
  if (!state.e2eeId || state.creatorId !== currentUserId()) return;
  const session = await client.acp.session.query({ chatId });
  let importProof: AcpImportProof | undefined;
  if (options.authorizeSession && session.needsImportProof && session.sessionId) {
    importProof = await signImportProof({
      workspaceId: session.workspace,
      workerId: session.workerId,
      chatId,
      agentId: session.agentId,
      sessionId: session.sessionId,
    });
  }
  await publishAcpBinding({
    chatId,
    e2eeId: state.e2eeId,
    scope: state.scope,
    members: state.scope === "shared" ? state.members : [],
    version: (session.binding?.version ?? 0) + 1,
    ...(importProof ? { importProof } : {}),
  });
}

/** Seals an interaction answer to the Worker and signs it; the Worker alone can validate it. */
export async function sealAcpAnswer(input: {
  workspaceId: string;
  workerId: string;
  chatId: string;
  requestKey: string;
  answer: AcpInteractionAnswer;
}): Promise<{ answer: string; signature: string; signerKeyId: string }> {
  const worker = await trustedWorker(input.workspaceId, input.workerId);
  const sealed = await sealBox({
    recipientPublicKey: worker.encryptionPublicKey,
    plaintext: utf8(JSON.stringify(input.answer)),
    aad: {
      table: "acp_interactions",
      workspace: input.workspaceId,
      parent: input.chatId,
      record: input.requestKey,
      field: "answer",
    },
    pad: "content",
  });
  const { signature, signerKeyId } = await signAsUser(
    acpAnswerStatement({
      workspaceId: input.workspaceId,
      workerId: input.workerId,
      chatId: input.chatId,
      requestKey: input.requestKey,
      answer: sealed,
    }),
  );
  return { answer: wire(sealed), signature: wire(signature), signerKeyId };
}

/** First prompt reduced to one line of at most 80 characters, for the browser's fallback title. */
export function acpFallbackTitle(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 80);
}

/**
 * What reading a Worker's objects depends on: the roster-verified signing key of the chat's Worker,
 * the stored epoch capsule, and the chat seed. Production reads the verified roster, the server
 * and the unlocked key store; tests substitute them to exercise the verification itself.
 */
export type AcpReadSources = {
  workerSigningKey(chat: AcpChatContext): Promise<Uint8Array>;
  streamCapsule(chat: AcpChatContext, epoch: number): Promise<AcpStreamCapsule | null>;
  chatSeed(chatId: string, epoch: number): Promise<Uint8Array>;
};

const liveSources: AcpReadSources = {
  workerSigningKey: async (chat) =>
    (await trustedWorker(chat.workspaceId, chat.workerId)).signingPublicKey,
  streamCapsule: (chat, epoch) =>
    cryptoClient().acp.streamCapsule.query({ chatId: chat.chatId, epoch }),
  chatSeed: openChatSeed,
};

/** Verifies a Worker's signature over an object at its AAD location; the roster decides the key. */
async function verifyWorkerObject(
  chat: AcpChatContext,
  location: { table: string; record: string; field: string },
  object: Uint8Array,
  signature: Uint8Array,
  sources: AcpReadSources,
): Promise<void> {
  const valid = await verify(
    await sources.workerSigningKey(chat),
    workerObjectStatement({
      workspaceId: chat.workspaceId,
      workerId: chat.workerId,
      table: location.table,
      parent: chat.e2eeId,
      record: location.record,
      field: location.field,
      object,
    }),
    signature,
  );
  if (!valid) throw new CryptoError("BAD_SIGNATURE", "Agent content is not signed by its Worker");
}

/**
 * Key of one ACP stream epoch's frames. The epoch capsule (`acp.streamCapsule`, served only while
 * the epoch is current) is accepted only when the roster-listed Worker signed it for this chat and
 * epoch; the key is cached per chat and epoch until the keys lock, so frames of an epoch that has
 * since been superseded still open. A failed attempt is not cached.
 */
function acpFrameKey(
  chat: AcpChatContext,
  epoch: number,
  sources: AcpReadSources,
): Promise<Uint8Array> {
  const cacheKey = `${chat.chatId}:${epoch}`;
  const cached = frameKeys.get(cacheKey);
  if (cached) return cached;
  const opening = (async () => {
    const stream = await sources.streamCapsule(chat, epoch);
    if (!stream) {
      throw new CryptoError("DECRYPT_FAILED", "The agent has not published this stream yet");
    }
    const encoded = bytes(stream.capsule);
    await verifyWorkerObject(
      chat,
      { table: "acp_streams", record: String(epoch), field: "capsule" },
      encoded,
      bytes(stream.signature),
      sources,
    );
    return openCapsule({
      seed: await sources.chatSeed(chat.chatId, stream.chatEpoch),
      capsule: decodeCapsule(encoded),
      aad: {
        table: "acp_streams",
        workspace: chat.workspaceId,
        parent: chat.e2eeId,
        record: String(epoch),
        field: "capsule",
      },
    });
  })();
  frameKeys.set(cacheKey, opening);
  opening.catch(() => {
    if (frameKeys.get(cacheKey) === opening) frameKeys.delete(cacheKey);
  });
  return opening;
}

/**
 * Decrypts frames of one stream epoch (`acp.stream` `frame` events). Throws, applying nothing,
 * when the epoch capsule is missing or not signed by the roster Worker. Each frame must
 * authenticate its range and kind as well as its payload; invalid frames stop the fold instead of
 * advancing it.
 */
export async function openAcpFrames(
  chat: AcpChatContext,
  epoch: number,
  rows: readonly AcpFrameWire[],
  sources: AcpReadSources = liveSources,
): Promise<AcpFrame[]> {
  const capsuleKey = await acpFrameKey(chat, epoch, sources);
  return Promise.all(
    rows.map(async (row): Promise<AcpFrame> => {
      const plaintext = await openWithCapsule({
        capsuleKey,
        envelope: bytes(row.payload),
        aad: {
          table: "chat_frames",
          workspace: chat.workspaceId,
          parent: chat.e2eeId,
          record: `${epoch}:${row.seqFrom}`,
          field: "payload",
        },
        pad: "content",
      });
      const opened: unknown = JSON.parse(decoder.decode(plaintext));
      if (
        !opened ||
        typeof opened !== "object" ||
        !("seqTo" in opened) ||
        opened.seqTo !== row.seqTo ||
        !("kind" in opened) ||
        opened.kind !== row.kind ||
        !("ops" in opened) ||
        !Array.isArray(opened.ops)
      )
        throw new CryptoError("BAD_ENVELOPE", "Agent frame metadata is invalid");
      return {
        seqFrom: row.seqFrom,
        seqTo: row.seqTo,
        kind: row.kind,
        payload: JSON.stringify(opened.ops),
      };
    }),
  );
}

/**
 * Opens a sealed interaction request (`acp.interactions` row) after verifying the roster Worker's
 * signature over it, so a backend-authored question is never shown. Throws on any failure.
 */
export async function openAcpInteraction(
  chat: AcpChatContext,
  row: { requestKey: string; sealed: SealedBox & { signature: string } },
  sources: AcpReadSources = liveSources,
): Promise<AcpInteractionRequest> {
  const box = bytes(row.sealed.box);
  await verifyWorkerObject(
    chat,
    { table: "acp_interactions", record: row.requestKey, field: "request" },
    box,
    bytes(row.sealed.signature),
    sources,
  );
  const plaintext = await openBox({
    seed: await sources.chatSeed(chat.chatId, row.sealed.epoch),
    box,
    aad: {
      table: "acp_interactions",
      workspace: chat.workspaceId,
      parent: chat.e2eeId,
      record: row.requestKey,
      field: "request",
    },
    pad: "content",
  });
  const request: unknown = JSON.parse(decoder.decode(plaintext));
  plaintext.fill(0);
  if (
    !request ||
    typeof request !== "object" ||
    !("kind" in request) ||
    (request.kind !== "permission" && request.kind !== "elicitation")
  ) {
    throw new CryptoError("BAD_ENVELOPE", "Invalid interaction request");
  }
  return request as AcpInteractionRequest;
}

/** Opens the Worker's sealed session error (`acp.session` `sealedError`, a JSON string). */
export async function openAcpError(
  chat: Pick<AcpChatContext, "chatId" | "workspaceId" | "e2eeId">,
  sealed: SealedBox,
): Promise<string> {
  const plaintext = await openBox({
    seed: await openChatSeed(chat.chatId, sealed.epoch),
    box: bytes(sealed.box),
    aad: {
      table: "acp_sessions",
      workspace: chat.workspaceId,
      parent: chat.e2eeId,
      record: String(sealed.epoch),
      field: "error",
    },
    pad: "short",
  });
  const message: unknown = JSON.parse(decoder.decode(plaintext));
  plaintext.fill(0);
  if (typeof message !== "string") throw new CryptoError("BAD_ENVELOPE", "Invalid session error");
  return message;
}

/**
 * Opens an agent session index title, sealed by the Worker to the workspace owner key epoch. Only
 * the owner can open it; the AAD binds it to the Worker, agent and session.
 */
export async function openAgentIndexTitle(input: {
  workspaceId: string;
  workerId: string;
  agentId: string;
  sessionId: string;
  sealedTitle: SealedBox;
}): Promise<string> {
  const owner = await getOwnerKey(input.workspaceId, input.sealedTitle.epoch);
  const plaintext = await openBox({
    seed: owner.seed,
    box: bytes(input.sealedTitle.box),
    aad: {
      table: "acp_agent_sessions",
      workspace: input.workspaceId,
      parent: input.workerId,
      record: `${input.agentId}:${input.sessionId}`,
      field: "title",
    },
    pad: "short",
  });
  try {
    return decoder.decode(plaintext);
  } finally {
    plaintext.fill(0);
  }
}
