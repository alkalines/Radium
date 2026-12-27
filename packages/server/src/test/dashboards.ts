import type { ChatScope } from "contracts/chatroom/chat";
import {
  CAPSULE_BYTES,
  DASHBOARD_AAD_TABLES,
  dashboardKeyBindingStatement,
  dashboardKeyStatement,
  generateEncryptionKeyPair,
  openBox,
  randomBytes,
  sealBox,
  sign,
  toBase64Url,
  fromBase64Url,
  utf8,
} from "radium-crypto";

import { newId } from "platform/db/id";
import type { ChatTestUser, KeyedTeam, WrapTargets } from "./chats";
import { fakeSealedKey, type TestIdentity } from "./e2ee";

const randomKeyId = () => toBase64Url(randomBytes(16));

type Audience = { scope: ChatScope; members: ChatTestUser[] };

/**
 * A manager's browser side of one dashboard's keys, as `lib/crypto/dashboard-keys.ts` does:
 * every epoch signed and bound, real content boxes, and wraps the server cannot open anyway.
 */
export class TestDashboard {
  readonly id = newId();
  readonly e2eeId = randomKeyId();
  readonly draftId = newId();
  epoch = 0;
  revision = 1;
  readonly pairs = new Map<number, { seed: Uint8Array; publicKey: Uint8Array }>();

  constructor(
    readonly setup: KeyedTeam,
    readonly creator: ChatTestUser,
    public audience: Audience,
  ) {}

  /** Who an epoch for `audience` must reach. */
  targets(audience = this.audience): WrapTargets {
    if (audience.scope === "workspace") {
      return { identities: [], workspace: this.setup.workspaceWrap };
    }
    return {
      identities: [this.creator.identity, ...audience.members.map((member) => member.identity)],
    };
  }

  wraps(epoch: number, targets: WrapTargets) {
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

  /** The next epoch, signed by `signer` and bound to `audience`. Does not advance `epoch`. */
  async nextEpoch(audience = this.audience, signer: TestIdentity = this.creator.identity) {
    const epoch = this.epoch + 1;
    const pair = await generateEncryptionKeyPair();
    this.pairs.set(epoch, pair);
    const members = audience.members.map((member) => member.id);
    const base = {
      workspaceId: this.setup.workspace,
      dashboardE2eeId: this.e2eeId,
      epoch,
      keyId: randomKeyId(),
      suite: 1,
      publicKey: pair.publicKey,
    };
    const binding = dashboardKeyBindingStatement({
      ...base,
      dashboardId: this.id,
      scope: audience.scope,
      creatorId: this.creator.id,
      members,
    });
    return {
      epoch,
      keyId: base.keyId,
      suite: 1 as const,
      publicKey: toBase64Url(pair.publicKey),
      signerKeyId: signer.keyId,
      signature: toBase64Url(await sign(signer.signingSeed, dashboardKeyStatement(base))),
      bindingSignature: toBase64Url(await sign(signer.signingSeed, binding)),
      ...(audience.scope === "shared" ? { bindingMembers: [...members].sort() } : {}),
    };
  }

  private aad(revision: number, field: "title" | "program") {
    return {
      table: DASHBOARD_AAD_TABLES.revisions,
      workspace: this.setup.workspace,
      parent: this.e2eeId,
      record: String(revision),
      field,
    };
  }

  /** Content of `revision` sealed to `epoch`. */
  async seal(
    revision: number,
    content: { title: string; program: string } = { title: "Sales", program: 'root = Text("1")' },
    epoch = this.epoch,
  ) {
    const recipientPublicKey = this.pairs.get(epoch)!.publicKey;
    const box = async (field: "title" | "program") =>
      toBase64Url(
        await sealBox({
          recipientPublicKey,
          plaintext: utf8(content[field]),
          pad: field === "title" ? "short" : "content",
          aad: this.aad(revision, field),
        }),
      );
    return { epoch, title: await box("title"), program: await box("program") };
  }

  /** Opens a served revision as a reader holding its epoch's seed would. */
  async open(served: { revision: number; epoch: number; title: string; program: string }) {
    const { seed } = this.pairs.get(served.epoch)!;
    const box = async (field: "title" | "program") =>
      new TextDecoder().decode(
        await openBox({
          seed,
          box: fromBase64Url(served[field]),
          pad: field === "title" ? "short" : "content",
          aad: this.aad(served.revision, field),
        }),
      );
    return { title: await box("title"), program: await box("program") };
  }

  /** Input of `dashboards.create`. */
  async createInput(chatId: string) {
    const { scope, members } = this.audience;
    const epoch = await this.nextEpoch();
    return {
      workspace: this.setup.workspace,
      id: this.id,
      draftId: this.draftId,
      chatId,
      scope,
      ...(scope === "shared" ? { members: members.map((member) => member.id) } : {}),
      keys: { e2eeId: this.e2eeId, epoch, wraps: this.wraps(1, this.targets()) },
      content: await this.seal(1, undefined, 1),
    };
  }

  async create(chatId: string) {
    const input = await this.createInput(chatId);
    await this.creator.caller.dashboards.create(input);
    this.epoch = 1;
    return this;
  }

  /** Input of `dashboards.rotate`: the next epoch for `audience`, resealing the latest revision. */
  async rotation(audience = this.audience, signer: TestIdentity = this.creator.identity) {
    const epoch = await this.nextEpoch(audience, signer);
    return {
      epoch,
      wraps: this.wraps(epoch.epoch, this.targets(audience)),
      base: this.revision,
      content: await this.seal(this.revision, undefined, epoch.epoch),
    };
  }

  /** Changes the audience as the creator, wrapping every earlier epoch for it too. */
  async changeAudience(audience: Audience) {
    const keys = await this.rotation(audience);
    const targets = this.targets(audience);
    for (let epoch = 1; epoch <= this.epoch; epoch++)
      keys.wraps.push(...this.wraps(epoch, targets));
    await this.creator.caller.dashboards.setAudience({
      dashboard: this.id,
      scope: audience.scope,
      ...(audience.scope === "shared"
        ? { members: audience.members.map((member) => member.id) }
        : {}),
      keys,
    });
    this.epoch += 1;
    this.audience = audience;
  }

  /** The `dashboards` entry a browser sends with a turn. */
  opened(content: { title: string; program: string }) {
    return {
      id: this.id,
      revision: this.revision,
      ...content,
      recipientKey: {
        e2eeId: this.e2eeId,
        epoch: this.epoch,
        publicKey: toBase64Url(this.pairs.get(this.epoch)!.publicKey),
      },
    };
  }
}

/** A box of a plausible size that opens nowhere. */
export const junkBox = () => toBase64Url(randomBytes(CAPSULE_BYTES + 64));
