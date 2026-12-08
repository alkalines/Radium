import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  acpAgentDefinitionStatement,
  acpAnswerStatement,
  acpBindingStatement,
  acpCommandStatement,
  chatKeyBindingStatement,
  chatKeyStatement,
  decodeCapsule,
  fromBase64Url,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  openBox,
  openCapsule,
  openWithCapsule,
  sealBox,
  sign,
  SUITE_1,
  toBase64Url,
  utf8,
  verify,
  workerObjectStatement,
  type ChatScopeName,
} from "radium-crypto";
import type {
  AcpBackend,
  AcpAgentDefinition,
  AcpAgentDefinitionWire,
  AcpAgentReport,
  AcpAgentSessionEntry,
  AcpChatE2ee,
  AcpCommandPayload,
  AcpConfig,
  AcpDeletedTarget,
  AcpInteractionAnswer,
  AcpInteractionRequest,
  AcpOp,
  AcpProfile,
  AcpSignedBinding,
} from "contracts/acp/contract";
import type { AcpGatewayModel } from "contracts/acp/gateway";
import type { WorkerTrust } from "../e2ee/trust.js";
import type {
  AcpAnsweredInteraction,
  AcpAssignment,
  AcpChatKey,
  AcpClaim,
  AcpEpochCapsule,
  AcpFrameInput,
  AcpGatewayState,
  AcpSealedRequest,
  AcpSessionPatch,
  AcpTransport,
  AcpWarmSession,
} from "./transport.js";

/*
 * Test double of a paired Worker's world: real keys for the owner, creator and member, a trust
 * anchor built from them, and an in-memory `AcpTransport` that plays the server. It stores only
 * what the server would (sealed bytes) and opens them with the chat key for assertions.
 */

export const WORKSPACE = "workspace-1";
export const WORKER_ID = "worker-1";
export const CHAT = "chat";
export const E2EE_ID = "e2ee-chat";

/** The E2EE id of a chat; the default chat keeps the shared constant. */
function e2eeIdOf(chat: string): string {
  return chat === CHAT ? E2EE_ID : `e2ee-${chat}`;
}

export interface User {
  userId: string;
  keyId: string;
  role: "owner" | "member";
  sign: { seed: Uint8Array; publicKey: Uint8Array };
}

export async function user(userId: string, role: User["role"]): Promise<User> {
  return { userId, keyId: `${userId}-key`, role, sign: await generateSigningKeyPair() };
}

/** Real keys for everyone involved; the creator is a plain member, so owner-only rules differ from it. */
export async function environment() {
  const [owner, creator, member] = await Promise.all([
    user("owner-user", "owner"),
    user("creator-user", "member"),
    user("member-user", "member"),
  ]);
  return {
    owner,
    creator,
    member,
    worker: { enc: await generateEncryptionKeyPair(), sign: await generateSigningKeyPair() },
    ownerEnc: await generateEncryptionKeyPair(),
    chatKey: await generateEncryptionKeyPair(),
  };
}
export type Environment = Awaited<ReturnType<typeof environment>>;

/** A `WorkerTrust` stand-in built from real keys: same verification contract, no server. */
export function fakeTrust(env: Environment): WorkerTrust {
  const users = new Map([env.owner, env.creator, env.member].map((entry) => [entry.keyId, entry]));
  const marks = new Map<string, number>();
  const pins = new Map<string, string>();
  const claims = new Map<string, number>();
  const trust = {
    workerId: WORKER_ID,
    workspaceId: WORKSPACE,
    keyId: "worker-key",
    encryptionSeed: () => env.worker.enc.seed.slice(),
    signObject: (parts: {
      table: string;
      parent: string;
      record: string;
      field: string;
      object: Uint8Array;
    }) =>
      sign(
        env.worker.sign.seed,
        workerObjectStatement({ workspaceId: WORKSPACE, workerId: WORKER_ID, ...parts }),
      ),
    verifyUser: async (input: {
      signerKeyId: string;
      message: Uint8Array;
      signature: Uint8Array;
    }) => {
      const signer = users.get(input.signerKeyId);
      if (!signer || !(await verify(signer.sign.publicKey, input.message, input.signature)))
        return null;
      return { userId: signer.userId, role: signer.role };
    },
    ownerPublicKey: async () => ({
      epoch: 1,
      keyId: "owner-epoch-key",
      publicKey: env.ownerEnc.publicKey,
    }),
    highWater: (name: string) => marks.get(name) ?? 0,
    advanceHighWater: async (name: string, value: number) => {
      marks.set(name, Math.max(marks.get(name) ?? 0, value));
    },
    claimOnce: async (name: string, expiresAt: number) => {
      if ((claims.get(name) ?? 0) > Date.now()) return false;
      claims.set(name, expiresAt);
      return true;
    },
    pin: async (name: string, value: string) => {
      if (!pins.has(name)) pins.set(name, value);
      return pins.get(name) === value;
    },
  };
  return trust as unknown as WorkerTrust;
}

/** The creator's signature over a chat's binding (`profile` defaults to native). */
export async function signedBinding(
  env: Environment,
  input: {
    version?: number;
    scope?: ChatScopeName;
    members?: string[];
    signer?: User;
    chat?: string;
    e2eeId?: string;
    creator?: User;
    profile?: AcpProfile;
    backend?: AcpBackend;
  } = {},
): Promise<AcpSignedBinding> {
  const { version = 1, scope = "personal", members = [], signer = env.creator } = input;
  const chat = input.chat ?? CHAT;
  const signature = await sign(
    signer.sign.seed,
    acpBindingStatement({
      workspaceId: WORKSPACE,
      chatId: chat,
      chatE2eeId: input.e2eeId ?? e2eeIdOf(chat),
      creatorUserId: (input.creator ?? env.creator).userId,
      workerId: WORKER_ID,
      agentId: "scripted",
      profile: input.profile ?? "native",
      backend: input.backend,
      cwd: tmpdir(),
      scope,
      members,
      version,
    }),
  );
  return { version, scope, members, signerKeyId: signer.keyId, signature: toBase64Url(signature) };
}

let commandCounter = 0;

/** A command as the server stores it: sealed to the Worker, with the issuer's signature. */
export interface SignedCommand {
  clientId: string;
  signed: { payload: string; signature: string; signerKeyId: string };
}

/** A command sealed to the Worker and signed by `signer`; `chat` is the statement's chat ("" for agent commands). */
export async function signedCommand(
  env: Environment,
  payload: AcpCommandPayload,
  options: { signer?: User; issuedAt?: number; chat?: string } = {},
): Promise<SignedCommand> {
  const { signer = env.creator, issuedAt = Date.now(), chat = CHAT } = options;
  const clientId = `client-${++commandCounter}`;
  const box = await sealBox({
    recipientPublicKey: env.worker.enc.publicKey,
    plaintext: utf8(JSON.stringify({ v: 1, issuedAt, command: payload })),
    aad: {
      table: "acp_commands",
      workspace: WORKSPACE,
      parent: chat,
      record: clientId,
      field: "payload",
    },
    pad: "content",
  });
  const signature = await sign(
    signer.sign.seed,
    acpCommandStatement({
      workspaceId: WORKSPACE,
      workerId: WORKER_ID,
      chatId: chat,
      kind: payload.kind,
      clientId,
      payload: box,
    }),
  );
  return {
    clientId,
    signed: {
      payload: toBase64Url(box),
      signature: toBase64Url(signature),
      signerKeyId: signer.keyId,
    },
  };
}

export async function sealedAnswer(
  env: Environment,
  input: { requestKey: string; answer: AcpInteractionAnswer; signature: "valid" | "forged" },
) {
  const box = await sealBox({
    recipientPublicKey: env.worker.enc.publicKey,
    plaintext: utf8(JSON.stringify(input.answer)),
    aad: {
      table: "acp_interactions",
      workspace: WORKSPACE,
      parent: CHAT,
      record: input.requestKey,
      field: "answer",
    },
    pad: "content",
  });
  const message = acpAnswerStatement({
    workspaceId: WORKSPACE,
    workerId: WORKER_ID,
    chatId: CHAT,
    requestKey: input.requestKey,
    answer: box,
  });
  // A forged answer claims the creator's key ID but is signed by someone else.
  const seed = input.signature === "valid" ? env.creator.sign.seed : env.member.sign.seed;
  return {
    answer: toBase64Url(box),
    signature: toBase64Url(await sign(seed, message)),
    signerKeyId: env.creator.keyId,
  };
}

/** A launch definition as the server serves it, authorized by `signer` (the owner by default). */
export async function authorized(
  env: Environment,
  value: AcpAgentDefinition,
  issuedAt = Date.now(),
  signer: User = env.owner,
): Promise<AcpAgentDefinitionWire> {
  const signature = await sign(
    signer.sign.seed,
    acpAgentDefinitionStatement({ workspaceId: WORKSPACE, issuedAt, definition: value }),
  );
  return {
    ...value,
    authorization: { issuedAt, signerKeyId: signer.keyId, signature: toBase64Url(signature) },
  };
}

const script = fileURLToPath(new URL("./test-agent.ts", import.meta.url));
const bun = execFileSync("bun", ["-p", "process.execPath"], { encoding: "utf8" }).trim();

/** The scripted test agent (`test-agent.ts`) as an owner-managed definition. */
export function definition(args: string[] = []): AcpAgentDefinition {
  return {
    agentId: "scripted",
    name: "Scripted",
    command: bun,
    args: [script, ...args],
    env: [],
    enabled: true,
    source: "custom",
  };
}

export const scriptPath = script;

/** Poll real subprocess I/O; it cannot use a fake clock. */
export async function until(check: () => boolean): Promise<void> {
  const expires = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > expires) throw new Error("Timed out waiting for observable ACP state");
    await delay(10);
  }
}

/** The session facts the server serves with a claim, besides the E2EE ones. */
type SessionView = Omit<NonNullable<AcpClaim["session"]>, "e2ee">;

interface ChatState {
  binding: SessionView;
  e2ee: AcpChatE2ee;
}

/** One sealed text opened with the chat key (errors and titles). */
interface SealedText {
  epoch: number;
  box: string;
}

export class SignedTransport implements AcpTransport {
  assignments: AcpAssignment[] = [];
  claims = new Map<string, AcpClaim>();
  receipts = new Map<string, { commandId: string; status: string; error?: string }>();
  /** Wire patches exactly as the Worker sent them. */
  patches: AcpSessionPatch[] = [];
  /** Plaintext of the sealed errors and titles, opened here for assertions only. */
  errors: string[] = [];
  titles: string[] = [];
  frames: { epoch: number; frame: AcpFrameInput }[] = [];
  epochStarts: { epoch: number; capsule: AcpEpochCapsule }[] = [];
  opened: {
    id: string;
    key: string;
    chatId: string;
    sealed: AcpSealedRequest;
    request: AcpInteractionRequest;
  }[] = [];
  resolved: { interactionId: string; status: string }[] = [];
  reopened: string[] = [];
  syncs: Parameters<AcpTransport["syncSessions"]>[0][] = [];
  indexed = new Map<string, AcpAgentSessionEntry>();
  reports: AcpAgentReport[] = [];
  reportCount = 0;
  savedDefaults: Record<string, NonNullable<AcpAgentReport["defaults"]>> = {};
  chatKeyCalls = 0;
  recovered = 0;
  /** Everything the Worker wrote, for the "no plaintext reached the server" check. */
  writes: unknown[] = [];
  warm = false;
  epoch = 0;
  chatKeyUnsigned = false;
  /** An epoch created before recipient binding: valid original signature, no binding. */
  chatKeyUnbound = false;
  chatKeyBound: Partial<{
    chatId: string;
    scope: ChatScopeName;
    creatorId: string;
    members: string[];
  }> = {};
  gateway: AcpGatewayState = { access: "off", keyId: null };
  mintCount = 0;
  mintGate?: Promise<void>;
  models: AcpGatewayModel[] = [{ slug: "small", name: "Small", context: 32000, output: 4000 }];
  /** The definitions the server serves; each carries its authorization. */
  catalog: AcpAgentDefinitionWire[] = [];

  private readonly chats = new Map<string, ChatState>();
  private readonly capsuleKeys = new Map<number, Uint8Array>();
  private plain: AcpOp[] = [];
  private issuedAt = 0;
  private commandListener?: (commands: AcpAssignment[]) => void;
  private definitionListener?: (definitions: AcpAgentDefinitionWire[]) => void;
  private warmListener?: (sessions: AcpWarmSession[]) => void;
  private answerListener?: (answers: AcpAnsweredInteraction[]) => void;
  private gatewayListener?: (state: AcpGatewayState) => void;

  constructor(
    readonly env: Environment,
    binding: AcpSignedBinding,
    profile: AcpProfile = "native",
    backend: AcpBackend = "host",
  ) {
    this.chats.set(CHAT, this.newChat(CHAT, binding, profile, backend));
  }

  private newChat(
    chat: string,
    binding: AcpSignedBinding,
    profile: AcpProfile,
    backend: AcpBackend = "host",
  ): ChatState {
    return {
      binding: {
        agentId: "scripted",
        profile,
        backend,
        cwd: tmpdir(),
        sessionId: null,
        status: "idle",
        epoch: 0,
      },
      e2ee: {
        e2eeId: e2eeIdOf(chat),
        keyEpoch: 1,
        rekey: false,
        creatorUserId: this.env.creator.userId,
        binding,
        sessionProof: null,
      },
    };
  }

  /** The default chat's session facts; mutate to stage a scenario. */
  get binding(): SessionView {
    return this.chats.get(CHAT)!.binding;
  }
  /** The default chat's E2EE facts; mutate to stage a scenario. */
  get e2ee(): AcpChatE2ee {
    return this.chats.get(CHAT)!.e2ee;
  }
  set e2ee(value: AcpChatE2ee) {
    this.chats.get(CHAT)!.e2ee = value;
  }

  /** Serve another chat of this Worker, bound by its creator for `profile`. */
  async bindChat(
    chat: string,
    profile: AcpProfile = "native",
    backend: AcpBackend = "host",
  ): Promise<void> {
    this.chats.set(
      chat,
      this.newChat(
        chat,
        await signedBinding(this.env, { chat, profile, backend }),
        profile,
        backend,
      ),
    );
  }

  /** Bind `sessionId` to `chat` with the proof the Worker itself would have written. */
  async adoptSession(sessionId: string, chat = CHAT): Promise<void> {
    const state = this.chats.get(chat)!;
    const signature = await sign(
      this.env.worker.sign.seed,
      workerObjectStatement({
        workspaceId: WORKSPACE,
        workerId: WORKER_ID,
        table: "acp_sessions",
        parent: chat,
        record: sessionId,
        field: "sessionId",
        object: utf8(state.binding.agentId),
      }),
    );
    state.binding.sessionId = sessionId;
    state.e2ee = {
      ...state.e2ee,
      sessionProof: { kind: "worker", signature: toBase64Url(signature) },
    };
  }

  gatewayState: AcpTransport["gatewayState"] = (receive) => {
    this.gatewayListener = receive;
    queueMicrotask(() => receive(this.gateway));
    return () => {
      this.gatewayListener = undefined;
    };
  };
  publishGateway(state: AcpGatewayState) {
    this.gateway = state;
    this.gatewayListener?.(state);
  }
  async mintGatewayKey() {
    this.mintCount++;
    const minted = { keyId: `key-${this.mintCount}`, key: `gateway-secret-${this.mintCount}` };
    await this.mintGate;
    this.publishGateway({ access: "active", keyId: minted.keyId });
    return minted;
  }
  async gatewayModels() {
    return this.models;
  }

  definitions: AcpTransport["definitions"] = (receive) => {
    this.definitionListener = receive;
    queueMicrotask(() => receive(this.catalog));
    return () => {
      this.definitionListener = undefined;
    };
  };
  /** Serve these definitions, authorized by the owner with a rising issue time. */
  async serve(definitions: AcpAgentDefinition[]) {
    this.catalog = await Promise.all(
      definitions.map((value) => authorized(this.env, value, this.nextIssuedAt())),
    );
    this.definitionListener?.(this.catalog);
  }
  private nextIssuedAt(): number {
    this.issuedAt = Math.max(Date.now(), this.issuedAt + 1);
    return this.issuedAt;
  }

  commands: AcpTransport["commands"] = (receive) => {
    this.commandListener = receive;
    queueMicrotask(() => receive(this.assignments));
    return () => {
      this.commandListener = undefined;
    };
  };
  warmSessions: AcpTransport["warmSessions"] = (receive) => {
    this.warmListener = receive;
    queueMicrotask(() => this.publishWarm());
    return () => {
      this.warmListener = undefined;
    };
  };
  answered: AcpTransport["answered"] = (receive) => {
    this.answerListener = receive;
    return () => {
      this.answerListener = undefined;
    };
  };
  publishWarm() {
    this.warmListener?.(
      this.warm
        ? [...this.chats].map(([chatId, state]) => ({
            chatId,
            epoch: this.epoch,
            agentId: state.binding.agentId,
            profile: state.binding.profile,
            backend: state.binding.backend,
            cwd: state.binding.cwd,
            sessionId: state.binding.sessionId,
            status: state.binding.status,
            e2ee: state.e2ee,
          }))
        : [],
    );
  }
  publishAnswer(row: AcpAnsweredInteraction) {
    this.answerListener?.([row]);
  }

  /** Queue a command as the server serves it: sealed and signed, never plaintext. */
  addSigned(
    command: SignedCommand,
    kind: AcpCommandPayload["kind"],
    forkTarget: AcpClaim["forkTarget"] = null,
    scope: { chat: string | null; target?: AcpDeletedTarget } = { chat: CHAT },
  ) {
    const id = crypto.randomUUID();
    const state = scope.chat === null ? undefined : this.chats.get(scope.chat);
    this.claims.set(id, {
      commandId: id,
      kind,
      clientId: command.clientId,
      signed: command.signed,
      target: scope.target ?? null,
      forkTarget,
      by: "user",
      chatId: scope.chat,
      session: state ? { ...state.binding, e2ee: state.e2ee } : null,
    });
    this.assignments = [
      ...this.assignments,
      { id, kind, chatId: scope.chat, createdAt: Date.now() },
    ];
    this.commandListener?.(this.assignments);
    return id;
  }

  /**
   * Sign and queue `payload` the way a browser would: agent commands by the owner with no chat,
   * `close`/`delete` against the chat's binding snapshot, everything else by the creator.
   */
  async add(payload: AcpCommandPayload, chat = CHAT): Promise<string> {
    if (
      payload.kind === "sync_sessions" ||
      payload.kind === "authenticate" ||
      payload.kind === "logout"
    ) {
      const command = await signedCommand(this.env, payload, { signer: this.env.owner, chat: "" });
      return this.addSigned(command, payload.kind, null, { chat: null });
    }
    const command = await signedCommand(this.env, payload, { chat });
    if (payload.kind === "close" || payload.kind === "delete") {
      const state = this.chats.get(chat)!;
      const target: AcpDeletedTarget = {
        chat,
        e2eeId: state.e2ee.e2eeId,
        creatorUserId: state.e2ee.creatorUserId,
        agentId: state.binding.agentId,
        profile: state.binding.profile,
        ...(state.binding.backend === "sandbox" ? { backend: state.binding.backend } : {}),
        cwd: state.binding.cwd,
        sessionId: state.binding.sessionId!,
        binding: state.e2ee.binding!,
        sessionProof: state.e2ee.sessionProof!,
      };
      return this.addSigned(command, payload.kind, null, { chat: null, target });
    }
    return this.addSigned(command, payload.kind, null, { chat });
  }

  /** The user answers request `index` with a validly signed, sealed answer. */
  async answer(index: number, answer: AcpInteractionAnswer) {
    const interaction = this.opened[index]!;
    this.publishAnswer({
      id: interaction.id,
      chatId: interaction.chatId,
      requestKey: interaction.key,
      sealed: await sealedAnswer(this.env, {
        requestKey: interaction.key,
        answer,
        signature: "valid",
      }),
    });
  }

  /** Timeline ops of every accepted frame, opened with the chat key. */
  ops(): AcpOp[] {
    return this.plain;
  }
  /** The latest session config the viewers received through frames. */
  config(): AcpConfig | undefined {
    for (const op of this.plain.toReversed())
      if (op.op === "session.patch" && op.config) return op.config;
    return undefined;
  }
  /** Forget the relayed frames (a host restart rebuilds them). */
  clearFrames() {
    this.frames = [];
    this.plain = [];
  }

  async claim({ commandId }: { commandId: string }) {
    const claim = this.claims.get(commandId) ?? null;
    this.claims.delete(commandId);
    this.assignments = this.assignments.filter((row) => row.id !== commandId);
    queueMicrotask(() => this.commandListener?.(this.assignments));
    return claim;
  }
  async finish(args: { commandId: string; status: "done" | "failed"; error?: string }) {
    this.writes.push(args);
    this.receipts.set(args.commandId, args);
  }
  async openInteraction(args: { chatId: string; requestKey: string; sealed: AcpSealedRequest }) {
    this.writes.push(args);
    const id = crypto.randomUUID();
    const plaintext = await openBox({
      seed: this.env.chatKey.seed,
      box: fromBase64Url(args.sealed.box),
      aad: {
        table: "acp_interactions",
        workspace: WORKSPACE,
        parent: e2eeIdOf(args.chatId),
        record: args.requestKey,
        field: "request",
      },
      pad: "content",
    });
    const request = JSON.parse(new TextDecoder().decode(plaintext)) as AcpInteractionRequest;
    this.opened.push({
      id,
      key: args.requestKey,
      chatId: args.chatId,
      sealed: args.sealed,
      request,
    });
    return { interactionId: id };
  }
  async resolveInteraction(args: { interactionId: string; status: "resolved" | "cancelled" }) {
    this.resolved.push(args);
  }
  async reopenInteraction({ interactionId }: { interactionId: string }) {
    this.reopened.push(interactionId);
  }
  async chatKey({ chatId }: { chatId: string }): Promise<AcpChatKey> {
    this.chatKeyCalls++;
    const e2eeId = e2eeIdOf(chatId);
    const publicKey = this.env.chatKey.publicKey;
    const key = {
      workspaceId: WORKSPACE,
      chatE2eeId: e2eeId,
      epoch: 1,
      keyId: "chat-key-1",
      suite: SUITE_1,
      publicKey,
    };
    const signature = await sign(this.env.creator.sign.seed, chatKeyStatement(key));
    // What the creator signed as the key's binding; `chatKeyBound` overrides one field of it.
    const policy = {
      chatId,
      scope: "personal" as ChatScopeName,
      creatorId: this.env.creator.userId,
      members: [] as string[],
      ...this.chatKeyBound,
    };
    const binding = await sign(
      this.env.creator.sign.seed,
      chatKeyBindingStatement({ ...key, ...policy }),
    );
    return {
      e2eeId,
      epoch: 1,
      keyId: "chat-key-1",
      suite: SUITE_1,
      publicKey: toBase64Url(publicKey),
      signerKeyId: this.chatKeyUnsigned ? null : this.env.creator.keyId,
      signature: this.chatKeyUnsigned ? null : toBase64Url(signature),
      bindingSignature: this.chatKeyUnbound ? null : toBase64Url(binding),
      bindingMembers: policy.scope === "shared" ? policy.members : null,
      rekey: false,
    };
  }
  async startEpoch(args: { chatId: string; epoch: number; capsule: AcpEpochCapsule }) {
    this.epoch = args.epoch;
    this.epochStarts.push({ epoch: args.epoch, capsule: args.capsule });
    if (this.warm) {
      this.capsuleKeys.set(
        args.epoch,
        await openCapsule({
          seed: this.env.chatKey.seed,
          capsule: decodeCapsule(fromBase64Url(args.capsule.capsule)),
          aad: {
            table: "acp_streams",
            workspace: WORKSPACE,
            parent: e2eeIdOf(args.chatId),
            record: String(args.epoch),
            field: "capsule",
          },
        }),
      );
    }
    return { accepted: this.warm };
  }
  async appendFrames(args: { chatId: string; epoch: number; frames: AcpFrameInput[] }) {
    this.writes.push(args);
    const capsuleKey = this.capsuleKeys.get(args.epoch);
    if (!this.warm || args.epoch !== this.epoch || !capsuleKey) return { status: "cold" as const };
    for (const frame of args.frames) {
      const plaintext = await openWithCapsule({
        capsuleKey,
        envelope: fromBase64Url(frame.payload),
        aad: {
          table: "chat_frames",
          workspace: WORKSPACE,
          parent: e2eeIdOf(args.chatId),
          record: `${args.epoch}:${frame.seqFrom}`,
          field: "payload",
        },
        pad: "content",
      });
      const opened = JSON.parse(new TextDecoder().decode(plaintext)) as { ops: AcpOp[] };
      this.frames.push({ epoch: args.epoch, frame });
      this.plain.push(...opened.ops);
    }
    return { status: "ok" as const };
  }

  private async openShort(
    chatId: string,
    sealed: SealedText,
    location: { table: string; field: string },
  ): Promise<unknown> {
    const plaintext = await openBox({
      seed: this.env.chatKey.seed,
      box: fromBase64Url(sealed.box),
      aad: {
        ...location,
        workspace: WORKSPACE,
        parent: e2eeIdOf(chatId),
        record: String(sealed.epoch),
      },
      pad: "short",
    });
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  async updateSession({ chatId, patch }: { chatId: string; patch: AcpSessionPatch }) {
    if (patch.sealedError) {
      const text = await this.openShort(chatId, patch.sealedError, {
        table: "acp_sessions",
        field: "error",
      });
      this.errors.push(String(text));
    }
    if (patch.sealedTitle) {
      const text = (await this.openShort(chatId, patch.sealedTitle, {
        table: "aisdk_chats",
        field: "title",
      })) as { title: string };
      this.titles.push(text.title);
    }
    // Recorded only once its sealed text is opened, so a patch is never seen without it.
    this.writes.push(patch);
    this.patches.push(patch);
    const state = this.chats.get(chatId);
    if (state) {
      if (patch.sessionId) {
        state.binding.sessionId = patch.sessionId;
        if (patch.sessionProof)
          state.e2ee = {
            ...state.e2ee,
            sessionProof: { kind: "worker", signature: patch.sessionProof },
          };
      }
      if (patch.status) state.binding.status = patch.status;
    }
    this.publishWarm();
  }
  async reportAgents({ agents }: { agents: AcpAgentReport[] }) {
    for (const agent of agents)
      if (agent.defaults) this.savedDefaults[agent.agentId] = structuredClone(agent.defaults);
    this.reports = structuredClone(agents).map((agent) => ({
      ...agent,
      ...(this.savedDefaults[agent.agentId] ? { defaults: this.savedDefaults[agent.agentId] } : {}),
    }));
    this.reportCount++;
    return structuredClone(this.savedDefaults);
  }
  async knownSessions() {
    return [...this.indexed.values()];
  }
  async syncSessions(args: Parameters<AcpTransport["syncSessions"]>[0]) {
    this.writes.push(args);
    this.syncs.push(structuredClone(args));
    for (const entry of args.upserts) this.indexed.set(entry.sessionId, structuredClone(entry));
    for (const id of args.removals) this.indexed.delete(id);
  }
  async recover() {
    this.recovered++;
  }
}
