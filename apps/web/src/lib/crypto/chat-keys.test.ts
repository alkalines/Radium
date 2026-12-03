import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  chatKeyBindingStatement,
  chatKeyStatement,
  createAccountKeys,
  CryptoError,
  encryptionPublicKeyFromSeed,
  equalBytes,
  fingerprint,
  fromBase64Url,
  generateEncryptionKeyPair,
  identitySelfSignature,
  openBox,
  randomBytes,
  sealBox,
  sign,
  toBase64Url,
  verify,
  type IdentityKeys,
} from "radium-crypto";
import { keyManager, KeysLockedError } from "./key-manager";
import * as workspaceKeys from "./workspace-keys";
import { configureCryptoClient } from "./runtime";
import { fakeServerClient } from "./test-server";
import { trust, type PublicIdentity } from "./trust-store";
import {
  changeChatScope,
  createChatKeys,
  openChatSeed,
  rememberChatSeed,
  signUnsignedChatKeys,
  writableChatKey,
  type ChatKeysSetupWire,
  type ChatScope,
  type WrapWire,
} from "./chat-keys";

const workspaceId = "workspace";

type EpochWire = ChatKeysSetupWire["epoch"];
type Mutation = { name: string; args: Record<string, unknown> };

/** A test account's private keys and the public identity the server would publish for it. */
type Account = {
  amk: Uint8Array;
  identity: IdentityKeys;
  public: PublicIdentity;
  selfSignature: Uint8Array;
};

async function account(userId: string): Promise<Account> {
  const keys = await createAccountKeys();
  const identity: PublicIdentity = {
    userId,
    keyId: toBase64Url(keys.identity.keyId),
    suite: keys.identity.suite,
    encryptionPublicKey: keys.identity.encryption.publicKey,
    signingPublicKey: keys.identity.signing.publicKey,
    fingerprint: await fingerprint({
      encryptionPublicKey: keys.identity.encryption.publicKey,
      signingPublicKey: keys.identity.signing.publicKey,
    }),
  };
  return { ...keys, public: identity, selfSignature: await identitySelfSignature(keys.identity) };
}

/**
 * Fake server for chats. `roster` stands in for the owner-signed roster's endorsements
 * (`trustedIdentity`), so the chat key code runs its real signing, wrapping and signer checks.
 * `chats` answers `e2ee.chatKeys` for the requested chat.
 */
function backend(input: {
  reader: Account;
  roster: Account[];
  workspaceUsers: Array<{ userId: string; keyId: string | null }>;
  chats: Map<string, Record<string, unknown>>;
  identities?: Account[];
  /** Users whose identity the server reports as retired. */
  retired?: string[];
  onMutation?: (name: string, args: Record<string, unknown>) => void;
  /** While `locked` is set the reader's keys are locked (no unlock event, so caches stay). */
  lock?: { locked: boolean };
}): Mutation[] {
  const mutations: Mutation[] = [];
  spyOn(keyManager, "getSnapshot").mockImplementation(() =>
    input.lock?.locked
      ? { state: "locked", userId: input.reader.public.userId }
      : {
          state: "unlocked",
          userId: input.reader.public.userId,
          keyId: input.reader.public.keyId,
          fingerprint: input.reader.public.fingerprint,
        },
  );
  spyOn(keyManager, "useAmk").mockImplementation(async (fn) =>
    fn(input.reader.amk, input.reader.identity),
  );
  // Pins: this account is itself, everyone else was approved before.
  spyOn(trust, "check").mockImplementation(async (userId) =>
    userId === input.reader.public.userId ? "self" : "tofu",
  );
  spyOn(workspaceKeys, "trustedIdentity").mockImplementation(async (_workspace, userId) => {
    const endorsed = input.roster.find((member) => member.public.userId === userId);
    if (!endorsed) throw new CryptoError("DECRYPT_FAILED", "Identity unavailable");
    return endorsed.public;
  });
  configureCryptoClient(
    fakeServerClient(({ path, kind, input: args }) => {
      const record = (args ?? {}) as Record<string, unknown>;
      if (kind === "mutate") {
        mutations.push({ name: path, args: record });
        input.onMutation?.(path, record);
        return null;
      }
      if (path === "e2ee.chatKeys") {
        const chat = input.chats.get(record.chatId as string);
        if (!chat) throw new Error(`Unknown chat ${String(record.chatId)}`);
        return chat;
      }
      if (path === "e2ee.workspaceKeyState") return { members: input.workspaceUsers };
      if (path === "e2ee.identityKeysByKeyId") {
        return (input.identities ?? [])
          .filter((identity) => (record.keyIds as string[]).includes(identity.public.keyId))
          .map((identity) => ({
            userId: identity.public.userId,
            keyId: identity.public.keyId,
            suite: identity.public.suite,
            encryptionPublicKey: toBase64Url(identity.public.encryptionPublicKey),
            signingPublicKey: toBase64Url(identity.public.signingPublicKey),
            selfSignature: toBase64Url(identity.selfSignature),
            status: input.retired?.includes(identity.public.userId) ? "retired" : "active",
          }));
      }
      throw new Error(`Unexpected query ${path}`);
    }),
  );
  return mutations;
}

/** `e2ee.chatKeys` of a chat, as the server serves it. */
function chatState(chatId: string, fields: Record<string, unknown>): Record<string, unknown> {
  return {
    chat: chatId,
    workspace: workspaceId,
    e2eeId: `${chatId}-e2ee`,
    keyEpoch: 1,
    scope: "shared",
    creatorId: "owner",
    rekey: false,
    workspaceKeyEpoch: 1,
    staleForWorkspace: false,
    members: ["member"],
    epochs: [],
    wraps: [],
    ...fields,
  };
}

/** An epoch input as the server stores and serves it back. */
function storedEpoch(epoch: EpochWire, signerUserId: string | null): Record<string, unknown> {
  return {
    signerKeyId: null,
    signature: null,
    bindingSignature: null,
    bindingMembers: null,
    ...epoch,
    signerUserId: epoch.signature ? signerUserId : null,
    createdAt: 1,
  };
}

/** Wrap inputs as the server serves them back to `userId` (their identity wraps only). */
function storedWraps(wraps: WrapWire[], userId: string): Record<string, unknown>[] {
  return wraps
    .filter((wrap) => wrap.recipient === "identity" && wrap.userId === userId)
    .map((wrap) => ({ workspaceEpoch: null, ...wrap, id: toBase64Url(randomBytes(8)) }));
}

/** Applies `e2ee.rotateChatKey` and `chats.setScope` like the server, for `reader`'s view. */
function applyKeyChanges(chat: Record<string, unknown>, reader: string) {
  return (name: string, args: Record<string, unknown>) => {
    const keys =
      name === "e2ee.rotateChatKey"
        ? { rotate: args.epoch as EpochWire, wraps: args.wraps as WrapWire[] }
        : name === "chats.setScope"
          ? (args.keys as { rotate?: EpochWire; wraps: WrapWire[] } | undefined)
          : undefined;
    if (name === "chats.setScope") {
      Object.assign(chat, {
        scope: args.scope,
        members: (args.members as string[] | undefined) ?? [],
      });
    }
    if (!keys?.rotate) return;
    Object.assign(chat, {
      keyEpoch: keys.rotate.epoch,
      rekey: false,
      epochs: [...(chat.epochs as unknown[]), storedEpoch(keys.rotate, reader)],
      wraps: [...(chat.wraps as unknown[]), ...storedWraps(keys.wraps, reader)],
    });
  };
}

async function expectSignedBy(signer: Account, e2eeId: string, epoch: EpochWire) {
  expect(epoch.signerKeyId).toBe(signer.public.keyId);
  const statement = chatKeyStatement({
    workspaceId,
    chatE2eeId: e2eeId,
    epoch: epoch.epoch,
    keyId: epoch.keyId,
    suite: epoch.suite,
    publicKey: fromBase64Url(epoch.publicKey),
  });
  expect(
    await verify(signer.public.signingPublicKey, statement, fromBase64Url(epoch.signature!)),
  ).toBe(true);
}

type Policy = { scope: ChatScope; creatorId: string; members: string[] };

/** The binding of `epoch` verifies for exactly this chat ID and policy, with matching wire members. */
async function expectBound(
  signer: Account,
  chatId: string,
  e2eeId: string,
  epoch: EpochWire,
  policy: Policy,
) {
  expect(epoch.signerKeyId).toBe(signer.public.keyId);
  expect(epoch.bindingMembers).toEqual(
    policy.scope === "shared" ? [...new Set(policy.members)].sort() : undefined,
  );
  const statement = chatKeyBindingStatement({
    chatId,
    workspaceId,
    chatE2eeId: e2eeId,
    epoch: epoch.epoch,
    keyId: epoch.keyId,
    suite: epoch.suite,
    publicKey: fromBase64Url(epoch.publicKey),
    ...policy,
  });
  expect(
    await verify(signer.public.signingPublicKey, statement, fromBase64Url(epoch.bindingSignature!)),
  ).toBe(true);
}

/**
 * A stored epoch row and its seed: unsigned, signed by `signer`, or also bound by `signer` to
 * `bound`'s chat ID and policy exactly as an honest client binds it.
 */
async function epochRow(input: {
  e2eeId: string;
  epoch: number;
  signer?: Account;
  bound?: Policy & { chatId: string };
}) {
  const pair = await generateEncryptionKeyPair();
  const keyId = toBase64Url(randomBytes(16));
  const statement = {
    workspaceId,
    chatE2eeId: input.e2eeId,
    epoch: input.epoch,
    keyId,
    suite: pair.suite,
    publicKey: pair.publicKey,
  };
  const row: Record<string, unknown> = {
    epoch: input.epoch,
    keyId,
    suite: pair.suite,
    publicKey: toBase64Url(pair.publicKey),
    signerUserId: null,
    signerKeyId: null,
    signature: null,
    bindingSignature: null,
    bindingMembers: null,
    createdAt: 1,
  };
  if (input.signer) {
    const seed = input.signer.identity.signing.seed;
    Object.assign(row, {
      signerUserId: input.signer.public.userId,
      signerKeyId: input.signer.public.keyId,
      signature: toBase64Url(await sign(seed, chatKeyStatement(statement))),
    });
    if (input.bound) {
      const { chatId, ...policy } = input.bound;
      Object.assign(row, {
        bindingSignature: toBase64Url(
          await sign(seed, chatKeyBindingStatement({ ...statement, chatId, ...policy })),
        ),
        bindingMembers: policy.scope === "shared" ? [...new Set(policy.members)].sort() : null,
      });
    }
  }
  return { row, seed: pair.seed };
}

/** A chat seed sealed to `recipient`'s identity, as anyone holding the seed can produce it. */
async function identityWrap(recipient: Account, e2eeId: string, epoch: number, seed: Uint8Array) {
  return {
    id: toBase64Url(randomBytes(8)),
    chatEpoch: epoch,
    recipient: "identity",
    userId: recipient.public.userId,
    workspaceEpoch: null,
    recipientKeyId: recipient.public.keyId,
    sealed: toBase64Url(
      await sealBox({
        recipientPublicKey: recipient.public.encryptionPublicKey,
        plaintext: seed,
        aad: {
          table: "e2ee_chat_key_wraps",
          workspace: workspaceId,
          parent: e2eeId,
          record: String(epoch),
          field: recipient.public.keyId,
        },
        pad: "none",
      }),
    ),
  };
}

/** The owner-signed roster as `verifyWorkspaceState` returns it after verification. */
function verifiedRoster(ownerId: string, members: string[]) {
  spyOn(workspaceKeys, "verifyWorkspaceState").mockResolvedValue({
    verifiedRoster: { owner: { userId: ownerId }, members: members.map((userId) => ({ userId })) },
  } as never);
}

/** Each wrap opens with its recipient's own identity key to the seed of the signed public key. */
async function expectWrapsOpen(
  e2eeId: string,
  epoch: EpochWire,
  wraps: WrapWire[],
  recipients: Account[],
) {
  expect(wraps.map((wrap) => (wrap.recipient === "identity" ? wrap.userId : "")).sort()).toEqual(
    recipients.map((recipient) => recipient.public.userId).sort(),
  );
  for (const recipient of recipients) {
    const wrap = wraps.find(
      (entry) => entry.recipient === "identity" && entry.userId === recipient.public.userId,
    )!;
    expect(wrap.recipientKeyId).toBe(recipient.public.keyId);
    const seed = await openBox({
      seed: recipient.identity.encryption.seed,
      box: fromBase64Url(wrap.sealed),
      aad: {
        table: "e2ee_chat_key_wraps",
        workspace: workspaceId,
        parent: e2eeId,
        record: String(epoch.epoch),
        field: wrap.recipientKeyId,
      },
      pad: "none",
    });
    expect(
      equalBytes(await encryptionPublicKeyFromSeed(seed), fromBase64Url(epoch.publicKey)),
    ).toBe(true);
  }
}

/** Creates a chat's keys as the Session does and stores them as `chats.create` would. */
async function createdChat(chatId: string, creator: string, scope: ChatScope, members: string[]) {
  const created = await createChatKeys({ workspaceId, scope, members });
  const chat = chatState(chatId, {
    scope,
    creatorId: creator,
    members,
    e2eeId: created.e2eeId,
    epochs: [storedEpoch(created.keys.epoch, creator)],
    wraps: storedWraps(created.keys.wraps, creator),
  });
  return { created, chat };
}

afterEach(() => mock.restore());

describe("new chats", () => {
  test("the first write replaces the unbound creation epoch with a bound one that cannot be redirected", async () => {
    const [bob, attacker] = await Promise.all([account("bob"), account("attacker")]);
    const chats = new Map<string, Record<string, unknown>>();
    const mutations = backend({
      reader: bob,
      roster: [],
      identities: [bob],
      workspaceUsers: [{ userId: "bob", keyId: bob.public.keyId }],
      chats,
      onMutation: (name, args) => applyKeyChanges(chats.get("fresh")!, "bob")(name, args),
    });
    const { created, chat } = await createdChat("fresh", "bob", "personal", []);
    chats.set("fresh", chat);
    rememberChatSeed("fresh", created.e2eeId, 1, created.seed);
    await expectSignedBy(bob, created.e2eeId, created.keys.epoch);
    expect(created.keys.epoch.bindingSignature).toBeUndefined();

    const key = await writableChatKey("fresh");
    expect(key.epoch).toBe(2);
    expect(mutations.map((call) => call.name)).toEqual(["e2ee.rotateChatKey"]);
    const epoch = mutations[0]!.args.epoch as EpochWire;
    await expectBound(bob, "fresh", created.e2eeId, epoch, {
      scope: "personal",
      creatorId: "bob",
      members: [],
    });
    await expectWrapsOpen(created.e2eeId, epoch, mutations[0]!.args.wraps as WrapWire[], [bob]);
    expect((await writableChatKey("fresh")).epoch).toBe(2);

    // The verified binding no longer covers a substituted row, which is never written to.
    const epochs = chat.epochs as Array<Record<string, unknown>>;
    epochs[1]!.publicKey = toBase64Url(attacker.public.encryptionPublicKey);
    await expect(writableChatKey("fresh")).rejects.toThrow("Chat key signature failed");
    expect(mutations).toHaveLength(1);
  });

  test("another reader opens a peer-signed epoch only while its signer is roster-endorsed", async () => {
    const [owner, member, other] = await Promise.all([
      account("owner"),
      account("member"),
      account("other"),
    ]);
    const users = [
      { userId: "owner", keyId: owner.public.keyId },
      { userId: "member", keyId: member.public.keyId },
      { userId: "other", keyId: other.public.keyId },
    ];
    backend({ reader: member, roster: [owner, other], workspaceUsers: users, chats: new Map() });
    const created = await createChatKeys({ workspaceId, scope: "shared", members: ["other"] });

    // What `chatKeys` returns to `other`: the member-signed epoch and only other's own wrap. The
    // signer is a picked member, not the creator, so only the roster can endorse them.
    const keyed = (chatId: string) =>
      chatState(chatId, {
        creatorId: "owner",
        members: ["member", "other"],
        e2eeId: created.e2eeId,
        epochs: [storedEpoch(created.keys.epoch, "member")],
        wraps: storedWraps(created.keys.wraps, "other"),
      });
    mock.restore();
    backend({
      reader: other,
      roster: [owner, member],
      workspaceUsers: users,
      chats: new Map([["peer-read", keyed("peer-read")]]),
      identities: [member],
    });
    const seed = await openChatSeed("peer-read", 1);
    expect(equalBytes(await encryptionPublicKeyFromSeed(seed), created.publicKey)).toBe(true);

    mock.restore();
    backend({
      reader: other,
      roster: [owner],
      workspaceUsers: users,
      chats: new Map([["unendorsed", keyed("unendorsed")]]),
      identities: [member],
    });
    await expect(openChatSeed("unendorsed", 1)).rejects.toThrow();
  });
});

test("a chat flagged for rekey starts a fresh bound epoch for the current audience", async () => {
  const [owner, member] = await Promise.all([account("owner"), account("member")]);
  const root = await epochRow({ e2eeId: "stale-e2ee", epoch: 1, signer: owner });
  const mutations = backend({
    reader: member,
    roster: [owner],
    identities: [owner],
    workspaceUsers: [
      { userId: "owner", keyId: owner.public.keyId },
      { userId: "member", keyId: member.public.keyId },
    ],
    chats: new Map([
      [
        "stale",
        chatState("stale", {
          e2eeId: "stale-e2ee",
          rekey: true,
          epochs: [root.row],
          wraps: [await identityWrap(member, "stale-e2ee", 1, root.seed)],
        }),
      ],
    ]),
  });

  expect((await writableChatKey("stale")).epoch).toBe(2);
  expect(mutations.map((call) => call.name)).toEqual(["e2ee.rotateChatKey"]);
  const epoch = mutations[0]!.args.epoch as EpochWire;
  await expectSignedBy(member, "stale-e2ee", epoch);
  await expectBound(member, "stale", "stale-e2ee", epoch, {
    scope: "shared",
    creatorId: "owner",
    members: ["member"],
  });
  await expectWrapsOpen("stale-e2ee", epoch, mutations[0]!.args.wraps as WrapWire[], [
    owner,
    member,
  ]);
});

describe("recipient binding", () => {
  test("a creator-signed workspace root with a forged identity wrap, replayed onto a personal chat ID, is refused", async () => {
    const bob = await account("bob");
    const e2eeId = "replayed-workspace-e2ee";
    // A valid root of Bob's workspace chat; anyone holding its seed (the owner) forges a wrap to Bob.
    const root = await epochRow({
      e2eeId,
      epoch: 1,
      signer: bob,
      bound: { chatId: "workspace-chat", scope: "workspace", creatorId: "bob", members: [] },
    });
    const mutations = backend({
      reader: bob,
      roster: [],
      identities: [bob],
      workspaceUsers: [{ userId: "bob", keyId: bob.public.keyId }],
      chats: new Map([
        [
          "personal-chat",
          chatState("personal-chat", {
            scope: "personal",
            creatorId: "bob",
            members: [],
            e2eeId,
            epochs: [root.row],
            wraps: [await identityWrap(bob, e2eeId, 1, root.seed)],
          }),
        ],
      ]),
    });
    await expect(writableChatKey("personal-chat")).rejects.toThrow("Chat key binding failed");
    expect(mutations).toEqual([]);
  });

  test("a workspace wrap is never opened for a chat outside workspace scope", async () => {
    const bob = await account("bob");
    const e2eeId = "personal-workspace-wrap-e2ee";
    const root = await epochRow({ e2eeId, epoch: 1, signer: bob });
    backend({
      reader: bob,
      roster: [],
      identities: [bob],
      workspaceUsers: [],
      chats: new Map([
        [
          "personal-workspace-wrap",
          chatState("personal-workspace-wrap", {
            scope: "personal",
            creatorId: "bob",
            members: [],
            e2eeId,
            epochs: [root.row],
            wraps: [
              {
                id: "wrap",
                chatEpoch: 1,
                recipient: "workspace",
                userId: null,
                workspaceEpoch: 1,
                recipientKeyId: "workspace-key",
                sealed: toBase64Url(new Uint8Array(8)),
              },
            ],
          }),
        ],
      ]),
    });
    const memberKey = spyOn(workspaceKeys, "getMemberKey");
    await expect(openChatSeed("personal-workspace-wrap", 1)).rejects.toThrow(
      "Missing chat key wrap",
    );
    expect(memberKey).not.toHaveBeenCalled();
  });

  test("an epoch bound to another chat is refused, in the same scope or after that chat was private", async () => {
    const [bob, alice] = await Promise.all([account("bob"), account("alice")]);
    const users = [
      { userId: "bob", keyId: bob.public.keyId },
      { userId: "alice", keyId: alice.public.keyId },
    ];
    const originals: Array<{ scope: ChatScope; members: string[] }> = [
      { scope: "shared", members: ["alice"] },
      // Formerly private, its seed later shared with Alice by widening.
      { scope: "personal", members: [] },
    ];
    for (const original of originals) {
      const e2eeId = `replayed-${original.scope}`;
      const root = await epochRow({
        e2eeId,
        epoch: 1,
        signer: bob,
        bound: { chatId: "chat-a", creatorId: "bob", ...original },
      });
      const chatId = `chat-b-${original.scope}`;
      mock.restore();
      const mutations = backend({
        reader: bob,
        roster: [alice],
        identities: [bob],
        workspaceUsers: users,
        chats: new Map([
          [
            chatId,
            chatState(chatId, {
              scope: "shared",
              creatorId: "bob",
              members: ["alice"],
              e2eeId,
              epochs: [root.row],
              wraps: [await identityWrap(bob, e2eeId, 1, root.seed)],
            }),
          ],
        ]),
      });
      await expect(writableChatKey(chatId)).rejects.toThrow("Chat key binding failed");
      expect(mutations).toEqual([]);
    }
  });

  test("a shared binding fails closed on altered members; only a proven departure starts a fresh epoch", async () => {
    const [bob, alice, mallory] = await Promise.all([
      account("bob"),
      account("alice"),
      account("mallory"),
    ]);
    const chatId = "members-chat";
    const e2eeId = "members-e2ee";
    const root = await epochRow({
      e2eeId,
      epoch: 1,
      signer: bob,
      bound: { chatId, scope: "shared", creatorId: "bob", members: ["alice"] },
    });
    const wraps = [await identityWrap(bob, e2eeId, 1, root.seed)];
    const served = (members: string[], roster: string[], rekey = false) => {
      mock.restore();
      const mutations = backend({
        reader: bob,
        roster: [alice, mallory],
        identities: [bob],
        workspaceUsers: [
          { userId: "bob", keyId: bob.public.keyId },
          { userId: "alice", keyId: alice.public.keyId },
          { userId: "mallory", keyId: mallory.public.keyId },
        ],
        chats: new Map([
          [
            chatId,
            chatState(chatId, {
              scope: "shared",
              creatorId: "bob",
              members,
              rekey,
              e2eeId,
              epochs: [root.row],
              wraps,
            }),
          ],
        ]),
      });
      verifiedRoster("owner", roster);
      return mutations;
    };

    // Exactly the bound policy: the epoch is written to as is.
    let mutations = served(["alice"], ["bob", "alice", "mallory"]);
    expect((await writableChatKey(chatId)).epoch).toBe(1);
    // An added member is never accepted, whatever the rekey state.
    mutations = served(["alice", "mallory"], ["bob", "alice", "mallory"], true);
    await expect(writableChatKey(chatId)).rejects.toThrow("Chat key binding failed");
    // A removed member still in the owner-signed roster is no proven departure.
    mutations = served([], ["bob", "alice", "mallory"], true);
    await expect(writableChatKey(chatId)).rejects.toThrow("Chat key binding failed");
    expect(mutations).toEqual([]);

    // Alice left the workspace: the pruned list only narrows, so the old epoch is replaced.
    mutations = served([], ["bob", "mallory"], true);
    expect((await writableChatKey(chatId)).epoch).toBe(2);
    expect(mutations.map((call) => call.name)).toEqual(["e2ee.rotateChatKey"]);
    const epoch = mutations[0]!.args.epoch as EpochWire;
    await expectBound(bob, chatId, e2eeId, epoch, {
      scope: "shared",
      creatorId: "bob",
      members: [],
    });
    await expectWrapsOpen(e2eeId, epoch, mutations[0]!.args.wraps as WrapWire[], [bob]);
  });

  test("writing replaces unsigned, retired-signer and unbound epochs instead of certifying them", async () => {
    const [owner, member] = await Promise.all([account("owner"), account("member")]);
    const users = [
      { userId: "owner", keyId: owner.public.keyId },
      { userId: "member", keyId: member.public.keyId },
    ];
    const policy: Policy = { scope: "shared", creatorId: "owner", members: ["member"] };
    const cases = [
      { name: "unsigned", signer: undefined, bound: false, retired: [] },
      { name: "retired", signer: owner, bound: true, retired: ["owner"] },
      { name: "unbound", signer: owner, bound: false, retired: [] },
    ];
    for (const current of cases) {
      const chatId = `prep-${current.name}`;
      const e2eeId = `prep-${current.name}-e2ee`;
      const { row } = await epochRow({
        e2eeId,
        epoch: 1,
        signer: current.signer,
        bound: current.bound ? { chatId, ...policy } : undefined,
      });
      mock.restore();
      const mutations = backend({
        reader: member,
        roster: [owner],
        identities: [owner, member],
        retired: current.retired,
        workspaceUsers: users,
        chats: new Map([[chatId, chatState(chatId, { e2eeId, epochs: [row] })]]),
      });
      expect((await writableChatKey(chatId)).epoch).toBe(2);
      expect(mutations.map((call) => call.name)).toEqual(["e2ee.rotateChatKey"]);
      const epoch = mutations[0]!.args.epoch as EpochWire;
      await expectBound(member, chatId, e2eeId, epoch, policy);
      await expectWrapsOpen(e2eeId, epoch, mutations[0]!.args.wraps as WrapWire[], [owner, member]);
    }
  });

  test("a chat created while locked continues under its remembered policy and is bound only to that policy", async () => {
    const [bob, alice, mallory] = await Promise.all([
      account("bob"),
      account("alice"),
      account("mallory"),
    ]);
    const values = new Map<string, string>([
      [
        "radium.e2ee.pub.v1:bob",
        JSON.stringify({
          identity: {
            keyId: bob.public.keyId,
            encryptionPublicKey: toBase64Url(bob.public.encryptionPublicKey),
          },
          workspaces: {},
        }),
      ],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (name: string) => values.get(name) ?? null,
        setItem: (name: string, value: string) => void values.set(name, value),
      },
    });
    try {
      const lock = { locked: true };
      const chats = new Map<string, Record<string, unknown>>();
      const mutations = backend({
        reader: bob,
        roster: [alice, mallory],
        identities: [bob],
        workspaceUsers: [],
        chats,
        lock,
      });
      /** Locked creation, then the server stores the unsigned epoch under the assigned chat ID. */
      const createLocked = async (chatId: string, scope: ChatScope, members: string[]) => {
        const created = await createChatKeys({ workspaceId, scope, members });
        expect(created.keys.epoch.signature).toBeUndefined();
        chats.set(
          chatId,
          chatState(chatId, {
            scope,
            creatorId: "bob",
            members,
            e2eeId: created.e2eeId,
            epochs: [storedEpoch(created.keys.epoch, "bob")],
            wraps: storedWraps(created.keys.wraps, "bob"),
          }),
        );
        rememberChatSeed(chatId, created.e2eeId, 1, created.seed);
        return created;
      };

      const own = await createLocked("locked-own", "personal", []);
      const local = await writableChatKey("locked-own");
      expect(local.epoch).toBe(1);
      expect(equalBytes(local.publicKey, own.publicKey)).toBe(true);
      // A served policy other than the remembered one is never continued; rotating needs unlock.
      chats.get("locked-own")!.scope = "workspace";
      await expect(writableChatKey("locked-own")).rejects.toBeInstanceOf(KeysLockedError);
      chats.get("locked-own")!.scope = "personal";

      const changed = await createLocked("locked-changed", "shared", ["alice"]);
      chats.get("locked-changed")!.members = ["alice", "mallory"];
      const pending = await createLocked("locked-pending", "personal", []);
      expect(mutations).toEqual([]);

      // Unlocked: writing to the pending chat binds the cached original policy, then uses it.
      lock.locked = false;
      expect((await writableChatKey("locked-pending")).epoch).toBe(1);
      expect(mutations.map((call) => call.name)).toEqual(["e2ee.signChatKey"]);
      const bound = mutations[0]!.args as EpochWire & { chatId: string };
      const pendingSigned = { ...pending.keys.epoch, ...bound, epoch: 1 };
      await expectSignedBy(bob, pending.e2eeId, pendingSigned);
      await expectBound(bob, "locked-pending", pending.e2eeId, pendingSigned, {
        scope: "personal",
        creatorId: "bob",
        members: [],
      });
      chats.get("locked-pending")!.epochs = [storedEpoch(pendingSigned, "bob")];

      // Signing after unlock: the unchanged policy is bound; a server-changed one gets v1 only.
      await signUnsignedChatKeys();
      const signed = mutations.slice(1).map((call) => call.args as EpochWire & { chatId: string });
      expect(signed.map((args) => args.chatId).sort()).toEqual(["locked-changed", "locked-own"]);
      const ownArgs = signed.find((args) => args.chatId === "locked-own")!;
      const changedArgs = signed.find((args) => args.chatId === "locked-changed")!;
      await expectBound(
        bob,
        "locked-own",
        own.e2eeId,
        { ...own.keys.epoch, ...ownArgs, epoch: 1 },
        {
          scope: "personal",
          creatorId: "bob",
          members: [],
        },
      );
      await expectSignedBy(bob, changed.e2eeId, {
        ...changed.keys.epoch,
        ...changedArgs,
        epoch: 1,
      });
      expect(changedArgs.bindingSignature).toBeUndefined();
      expect(changedArgs.bindingMembers).toBeUndefined();
      expect(JSON.parse(values.get("radium.e2ee.unsigned.v1:bob")!)).toEqual([]);
    } finally {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("every honest scope change starts a fresh bound epoch and keeps history readable", async () => {
    const [bob, alice] = await Promise.all([account("bob"), account("alice")]);
    type ScopeKeys = { rotate: EpochWire; wraps: WrapWire[] };
    const chats = new Map<string, Record<string, unknown>>();
    const mutations = backend({
      reader: bob,
      roster: [alice],
      identities: [bob],
      workspaceUsers: [
        { userId: "bob", keyId: bob.public.keyId },
        { userId: "alice", keyId: alice.public.keyId },
      ],
      chats,
      onMutation: (name, args) => applyKeyChanges(chats.get("scoped")!, "bob")(name, args),
    });
    const { created, chat } = await createdChat("scoped", "bob", "personal", []);
    chats.set("scoped", chat);
    rememberChatSeed("scoped", created.e2eeId, 1, created.seed);
    const e2eeId = created.e2eeId;
    // The first write binds a fresh epoch 2 to the chat.
    expect((await writableChatKey("scoped")).epoch).toBe(2);
    const first = mutations[0]!.args.epoch as EpochWire;
    await expectBound(bob, "scoped", e2eeId, first, {
      scope: "personal",
      creatorId: "bob",
      members: [],
    });

    // Widening to Alice: a fresh epoch bound to the next policy; older epochs are wrapped for her.
    await changeChatScope({ chatId: "scoped", scope: "shared", members: ["alice"] });
    const widen = mutations.at(-1)!.args.keys as ScopeKeys;
    expect(widen.rotate.epoch).toBe(3);
    await expectBound(bob, "scoped", e2eeId, widen.rotate, {
      scope: "shared",
      creatorId: "bob",
      members: ["alice"],
    });
    await expectWrapsOpen(
      e2eeId,
      widen.rotate,
      widen.wraps.filter((wrap) => wrap.chatEpoch === 3),
      [bob, alice],
    );
    await expectWrapsOpen(
      e2eeId,
      first,
      widen.wraps.filter((wrap) => wrap.chatEpoch === 2),
      [bob, alice],
    );
    await expectWrapsOpen(
      e2eeId,
      created.keys.epoch,
      widen.wraps.filter((wrap) => wrap.chatEpoch === 1),
      [bob, alice],
    );
    expect((await writableChatKey("scoped")).epoch).toBe(3);

    // Narrowing back is another fresh bound epoch, for Bob alone.
    await changeChatScope({ chatId: "scoped", scope: "personal" });
    const narrow = mutations.at(-1)!.args.keys as ScopeKeys;
    expect(narrow.rotate.epoch).toBe(4);
    await expectBound(bob, "scoped", e2eeId, narrow.rotate, {
      scope: "personal",
      creatorId: "bob",
      members: [],
    });
    await expectWrapsOpen(
      e2eeId,
      narrow.rotate,
      narrow.wraps.filter((wrap) => wrap.chatEpoch === 4),
      [bob],
    );
    expect((await writableChatKey("scoped")).epoch).toBe(4);

    // An unchanged policy needs no key change.
    await changeChatScope({ chatId: "scoped", scope: "personal" });
    expect(mutations.at(-1)!.args.keys).toBeUndefined();
    expect(mutations.map((call) => call.name)).toEqual([
      "e2ee.rotateChatKey",
      "chats.setScope",
      "chats.setScope",
      "chats.setScope",
    ]);
  });
});
