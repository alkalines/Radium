import type { ChatScope } from "contracts/chatroom/chat";
import type { ChatKeysSetupWire } from "contracts/e2ee/chat-keys";
import {
  CAPSULE_BYTES,
  chatKeyBindingStatement,
  chatKeyStatement,
  generateEncryptionKeyPair,
  randomBytes,
  sign,
  toBase64Url,
} from "radium-crypto";

import { appRouter } from "../trpc/router";
import { createTestContext, createTestUser } from "./auth";
import { createIdentity, fakeSealedKey, type TestIdentity, TestWorkspaceKeys } from "./e2ee";

const randomKeyId = () => toBase64Url(randomBytes(16));

/** Who a chat epoch's wraps go to: identities, and the workspace member key for workspace chats. */
export type WrapTargets = {
  identities: TestIdentity[];
  workspace?: { epoch: number; memberKeyId: string };
};

/**
 * The creator's client side of one chat's keys, as `lib/crypto/chat-keys.ts` does: epochs signed
 * by the creator (bound to the audience once the chat id is known) and wraps whose sealed bytes
 * the server cannot open anyway.
 */
export class TestChatKeys {
  readonly e2eeId = randomKeyId();
  epoch = 0;
  readonly publicKeys = new Map<number, Uint8Array>();

  constructor(
    readonly workspaceId: string,
    readonly signer: TestIdentity,
  ) {}

  private wraps(epoch: number, targets: WrapTargets) {
    return [
      ...targets.identities.map((identity) => ({
        chatEpoch: epoch,
        recipient: "identity" as const,
        userId: identity.userId,
        recipientKeyId: identity.keyId,
        sealed: fakeSealedKey(),
      })),
      ...(targets.workspace
        ? [
            {
              chatEpoch: epoch,
              recipient: "workspace" as const,
              workspaceEpoch: targets.workspace.epoch,
              recipientKeyId: targets.workspace.memberKeyId,
              sealed: fakeSealedKey(),
            },
          ]
        : []),
    ];
  }

  /**
   * The next epoch, signed by `signer`; with `binding` (the chat id and audience, known after
   * creation) also bound.
   */
  async nextEpoch(
    binding?: { chatId: string; scope: ChatScope; creatorId: string; members: string[] },
    signer: TestIdentity = this.signer,
  ) {
    const epoch = this.epoch + 1;
    const { publicKey } = await generateEncryptionKeyPair();
    const keyId = randomKeyId();
    this.epoch = epoch;
    this.publicKeys.set(epoch, publicKey);
    const base = {
      workspaceId: this.workspaceId,
      chatE2eeId: this.e2eeId,
      epoch,
      keyId,
      suite: 1,
      publicKey,
    };
    const signature = await sign(signer.signingSeed, chatKeyStatement(base));
    const members = binding?.scope === "shared" ? [...new Set(binding.members)].sort() : [];
    const bindingSignature = binding
      ? await sign(
          signer.signingSeed,
          chatKeyBindingStatement({
            ...base,
            chatId: binding.chatId,
            scope: binding.scope,
            creatorId: binding.creatorId,
            members: binding.members,
          }),
        )
      : undefined;
    return {
      epoch,
      keyId,
      suite: 1 as const,
      publicKey: toBase64Url(publicKey),
      signerKeyId: signer.keyId,
      signature: toBase64Url(signature),
      ...(bindingSignature
        ? {
            bindingSignature: toBase64Url(bindingSignature),
            ...(binding?.scope === "shared" ? { bindingMembers: members } : {}),
          }
        : {}),
    };
  }

  /** Keys for `chats.create`: epoch 1 (unbound) and its wraps. */
  async setup(targets: WrapTargets): Promise<ChatKeysSetupWire> {
    const epoch = await this.nextEpoch();
    return { e2eeId: this.e2eeId, epoch, wraps: this.wraps(1, targets) };
  }

  /** Input of `e2ee.rotateChatKey`: the next epoch bound to the audience, covering it. */
  async rotate(
    binding: { chatId: string; scope: ChatScope; creatorId: string; members: string[] },
    targets: WrapTargets,
    signer: TestIdentity = this.signer,
  ) {
    const epoch = await this.nextEpoch(binding, signer);
    return { epoch, wraps: this.wraps(epoch.epoch, targets) };
  }

  /** Wraps of every epoch so far to `targets` (widening). */
  wrapsForAll(targets: WrapTargets) {
    return Array.from({ length: this.epoch }, (_, index) => this.wraps(index + 1, targets)).flat();
  }

  /** A sealed box of the right shape for titles and queues (the server cannot open it). */
  box(epoch = this.epoch, bytes = 200) {
    return { epoch, box: toBase64Url(randomBytes(CAPSULE_BYTES + bytes)) };
  }
}

/** A signed-in test user with an active identity and its session cookie. */
export type ChatTestUser = {
  id: string;
  email: string;
  headers: Headers;
  caller: ReturnType<typeof appRouter.createCaller>;
  identity: TestIdentity;
};

export async function signedInWithKeys(): Promise<ChatTestUser> {
  const created = await createTestUser();
  const context = await createTestContext(created.headers);
  return {
    ...created,
    caller: appRouter.createCaller(context),
    identity: await createIdentity(context.db, created.id),
  };
}

/** An owner, two members and a stranger in a workspace whose keys cover both members. */
export type KeyedTeam = {
  owner: ChatTestUser;
  member: ChatTestUser;
  other: ChatTestUser;
  stranger: ChatTestUser;
  workspace: string;
  workspaceKeys: TestWorkspaceKeys;
  workspaceWrap: { epoch: number; memberKeyId: string };
};

export async function keyedTeam(): Promise<KeyedTeam> {
  const [owner, member, other, stranger] = await Promise.all([
    signedInWithKeys(),
    signedInWithKeys(),
    signedInWithKeys(),
    signedInWithKeys(),
  ]);
  const { id: workspace } = await owner.caller.workspaces.create();
  await owner.caller.workspaces.addMember({ workspace, email: member.email });
  await owner.caller.workspaces.addMember({ workspace, email: other.email });
  const workspaceKeys = new TestWorkspaceKeys(workspace, owner.identity);
  await owner.caller.e2ee.bootstrapWorkspaceKeys({
    workspace,
    ...(await workspaceKeys.next([member.identity, other.identity])),
  });
  const memberKeyId = workspaceKeys.memberKeys.get(1);
  if (!memberKeyId) throw new Error("No member key for epoch 1");
  return {
    owner,
    member,
    other,
    stranger,
    workspace,
    workspaceKeys,
    workspaceWrap: { epoch: 1, memberKeyId },
  };
}

/** Creates a chat as `creator` and rotates it to a bound epoch 2, as the web client does. */
export async function createKeyedChat(
  setup: KeyedTeam,
  creator: ChatTestUser,
  scope: ChatScope,
  members: ChatTestUser[] = [],
) {
  const keys = new TestChatKeys(setup.workspace, creator.identity);
  const targets: WrapTargets =
    scope === "workspace"
      ? { identities: [], workspace: setup.workspaceWrap }
      : { identities: [creator.identity, ...members.map((member) => member.identity)] };
  const { id } = await creator.caller.chats.create({
    workspace: setup.workspace,
    scope,
    ...(scope === "shared" ? { members: members.map((member) => member.id) } : {}),
    keys: await keys.setup(targets),
    sealedQueue: keys.box(1),
  });
  const binding = {
    chatId: id,
    scope,
    creatorId: creator.id,
    members: members.map((member) => member.id),
  };
  await creator.caller.e2ee.rotateChatKey({ chatId: id, ...(await keys.rotate(binding, targets)) });
  return { id, keys, targets, binding };
}
