import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ChatScope } from "contracts/chatroom/chat";
import type { SealedDashboardWire, ServedDashboard } from "contracts/chatroom/dashboards";
import { CryptoError, generateEncryptionKeyPair, randomBytes, toBase64Url } from "radium-crypto";
import {
  changeDashboardAudience,
  createDashboard,
  openDashboardContent,
  openDashboardForTurn,
  openDashboardTitle,
  reviseDashboard,
  writableDashboardKey,
} from "./dashboard-keys";
import type { WrapWire } from "./epoch-keys";
import { keyManager } from "./key-manager";
import { rewrapWorkspace } from "./rewrap";
import { configureCryptoClient } from "./runtime";
import { type Account, account, fakeServerClient } from "./test-server";
import { trust } from "./trust-store";
import * as workspaceKeys from "./workspace-keys";

const workspace = "workspace";
const content = { title: "Sales", program: 'root = Text("Revenue")' };

type EpochWire = Record<string, unknown> & { epoch: number };
type Rotation = {
  epoch: EpochWire;
  wraps: WrapWire[];
  base: number;
  content: SealedDashboardWire;
};

let owner: Account;
let member: Account;
let other: Account;
let reader: Account;
let locked = false;
const keyListeners = new Set<() => void>();
/** Member keys of the workspace, by epoch. The last is the current one. */
let workspaceEpochs: { epoch: number; keyId: string; seed: Uint8Array; publicKey: Uint8Array }[];

/** What the server stores for the one dashboard of a test. */
const stored = {
  id: "",
  e2eeId: "",
  scope: "personal" as ChatScope,
  creator: "owner",
  members: [] as string[],
  staleForWorkspace: false,
  epochs: [] as (EpochWire & { signerUserId: string })[],
  wraps: [] as (WrapWire & { id: string })[],
  revisions: [] as ServedDashboard[],
};

function storeRotation({ epoch, wraps, base, content: sealed }: Rotation) {
  expect(base).toBe(stored.revisions.length);
  expect(sealed.epoch).toBe(epoch.epoch);
  stored.epochs.push({ ...epoch, signerUserId: reader.public.userId });
  storeWraps(wraps);
  stored.revisions[base - 1] = { revision: base, ...sealed };
}

function storeWraps(wraps: WrapWire[]) {
  stored.wraps.push(...wraps.map((wrap) => ({ ...wrap, id: toBase64Url(randomBytes(8)) })));
}

const mutations: Record<string, (input: never) => unknown> = {
  "dashboards.create": (input: {
    id: string;
    scope: ChatScope;
    members?: string[];
    keys: { e2eeId: string; epoch: EpochWire; wraps: WrapWire[] };
    content: SealedDashboardWire;
  }) => {
    Object.assign(stored, {
      id: input.id,
      e2eeId: input.keys.e2eeId,
      scope: input.scope,
      creator: reader.public.userId,
      members: input.members ?? [],
      epochs: [{ ...input.keys.epoch, signerUserId: reader.public.userId }],
      wraps: [],
      revisions: [{ revision: 1, ...input.content }],
    });
    storeWraps(input.keys.wraps);
    return { id: input.id, created: true };
  },
  "dashboards.rotate": (input: Rotation) => {
    storeRotation(input);
    stored.staleForWorkspace = false;
  },
  "dashboards.setAudience": (input: { scope: ChatScope; members?: string[]; keys: Rotation }) => {
    Object.assign(stored, { scope: input.scope, members: input.members ?? [] });
    storeRotation(input.keys);
  },
  "dashboards.revise": (input: { base: number; content: SealedDashboardWire }) => {
    expect(input.base).toBe(stored.revisions.length);
    stored.revisions.push({ revision: input.base + 1, ...input.content });
  },
  "dashboards.replaceWraps": (input: { replacements: { oldWrap: string; wrap: WrapWire }[] }) => {
    const replaced = new Set(input.replacements.map((entry) => entry.oldWrap));
    stored.wraps = stored.wraps.filter((wrap) => !replaced.has(wrap.id));
    storeWraps(input.replacements.map((entry) => entry.wrap));
  },
};

function answer(path: string, input: { epoch?: number }): unknown {
  const currentEpoch = workspaceEpochs.at(-1)!.epoch;
  switch (path) {
    case "dashboards.keys":
      return {
        dashboard: stored.id,
        workspace,
        e2eeId: stored.e2eeId,
        keyEpoch: stored.epochs.length,
        scope: stored.scope,
        creatorId: stored.creator,
        rekey: false,
        staleForWorkspace: stored.staleForWorkspace,
        members: stored.members,
        epochs: stored.epochs.filter(
          (row) => input.epoch === undefined || row.epoch === input.epoch,
        ),
        wraps: stored.wraps.filter(
          (wrap) => wrap.recipient === "workspace" || wrap.userId === reader.public.userId,
        ),
        signers: [owner, member, other].map(({ public: identity, selfSignature }) => ({
          userId: identity.userId,
          keyId: identity.keyId,
          suite: identity.suite,
          encryptionPublicKey: toBase64Url(identity.encryptionPublicKey),
          signingPublicKey: toBase64Url(identity.signingPublicKey),
          selfSignature: toBase64Url(selfSignature),
          status: "active",
        })),
      };
    case "dashboards.get":
      return { content: stored.revisions.at(-1) };
    case "dashboards.staleWraps":
      return {
        page: stored.wraps
          .filter((wrap) => wrap.recipient === "workspace" && wrap.workspaceEpoch < currentEpoch)
          .map((wrap) => ({ ...wrap, dashboard: stored.id })),
        continueCursor: null,
      };
    case "e2ee.staleWorkspaceWraps":
      return { page: [], continueCursor: null, isDone: true };
    case "e2ee.workspaceKeyState":
      return {
        members: [owner, member, other].map(({ public: identity }) => ({
          userId: identity.userId,
          keyId: identity.keyId,
        })),
      };
    default:
      throw new Error(`Unexpected query ${path}`);
  }
}

/** Switches this "device" to another account, with none of the previous one's seeds in memory. */
function readAs(next: Account) {
  locked = true;
  for (const listener of keyListeners) listener();
  locked = false;
  reader = next;
}

async function rotateWorkspaceKey() {
  const pair = await generateEncryptionKeyPair();
  workspaceEpochs.push({
    epoch: workspaceEpochs.length + 1,
    keyId: toBase64Url(randomBytes(16)),
    ...pair,
  });
}

const ref = () => ({ id: stored.id, workspace, e2eeId: stored.e2eeId });
const save = (scope: ChatScope, members: string[] = []) =>
  createDashboard({ workspace, chatId: "chat", draftId: "draft", scope, members, content });

beforeEach(async () => {
  [owner, member, other] = await Promise.all([
    account("owner"),
    account("member"),
    account("other"),
  ]);
  reader = owner;
  workspaceEpochs = [];
  await rotateWorkspaceKey();

  spyOn(keyManager, "getSnapshot").mockImplementation(() => {
    const { userId, keyId, fingerprint } = reader.public;
    return locked ? { state: "locked", userId } : { state: "unlocked", userId, keyId, fingerprint };
  });
  spyOn(keyManager, "subscribe").mockImplementation((listener) => {
    keyListeners.add(listener);
    return () => keyListeners.delete(listener);
  });
  spyOn(keyManager, "useAmk").mockImplementation(async (fn) => fn(reader.amk, reader.identity));
  spyOn(trust, "check").mockImplementation(async (userId) =>
    userId === reader.public.userId ? "self" : "tofu",
  );
  spyOn(workspaceKeys, "trustedIdentity").mockImplementation(async (_, userId) => {
    const found = [owner, member, other].find((entry) => entry.public.userId === userId);
    if (!found) throw new CryptoError("DECRYPT_FAILED", "Identity unavailable");
    return found.public;
  });
  spyOn(workspaceKeys, "verifyWorkspaceState").mockResolvedValue({
    verifiedRoster: {
      owner: { userId: "owner" },
      members: [{ userId: "member" }, { userId: "other" }],
    },
  } as never);
  spyOn(workspaceKeys, "getCurrentMemberPublicKey").mockImplementation(async () =>
    workspaceEpochs.at(-1)!,
  );
  spyOn(workspaceKeys, "getMemberKey").mockImplementation(async (_, epoch) => {
    const found = workspaceEpochs.find((entry) => entry.epoch === epoch);
    if (!found) throw new CryptoError("DECRYPT_FAILED", "Workspace key unavailable");
    return found;
  });
  configureCryptoClient(
    fakeServerClient(({ path, kind, input }) => {
      if (kind === "query") return answer(path, input as { epoch?: number });
      return mutations[path]!(input as never) ?? null;
    }),
  );
});

afterEach(() => {
  readAs(owner);
  mock.restore();
});

test.each([
  { scope: "personal", members: [], readers: [] },
  { scope: "shared", members: ["member"], readers: ["member"] },
  { scope: "workspace", members: [], readers: ["member", "other"] },
] as const)("a $scope dashboard opens for its audience only", async (audience) => {
  await save(audience.scope, [...audience.members]);
  for (const person of [owner, member, other]) {
    readAs(person);
    const { userId } = person.public;
    const opened = openDashboardContent(ref(), stored.revisions[0]!);
    if (userId === "owner" || audience.readers.some((entry) => entry === userId)) {
      expect(await opened).toEqual(content);
      const { epoch, title } = stored.revisions[0]!;
      expect(await openDashboardTitle(ref(), 1, { epoch, box: title })).toBe("Sales");
    } else {
      await expect(opened).rejects.toThrow();
    }
  }
});

test("a new reader opens the whole history, and a removed one nothing newer", async () => {
  await save("shared", ["other"]);
  await reviseDashboard(stored.id, "rename", (latest) => ({ ...latest, title: "Sales 2026" }));
  await changeDashboardAudience({ dashboard: stored.id, scope: "shared", members: ["member"] });

  readAs(member);
  expect(await openDashboardContent(ref(), stored.revisions[0]!)).toEqual(content);
  expect(await openDashboardContent(ref(), stored.revisions[1]!)).toEqual({
    ...content,
    title: "Sales 2026",
  });
  readAs(other);
  await expect(openDashboardContent(ref(), stored.revisions[1]!)).rejects.toThrow();
});

test("a rotated workspace key starts a new epoch and rewraps the older ones", async () => {
  await save("workspace");
  await reviseDashboard(stored.id, "rename", (latest) => ({ ...latest, title: "Sales 2026" }));
  await rotateWorkspaceKey();
  stored.staleForWorkspace = true;

  const opened = await openDashboardForTurn(stored.id);
  expect(opened).toMatchObject({ revision: 2, title: "Sales 2026", program: content.program });
  expect(opened.recipientKey.epoch).toBe(2);
  await rewrapWorkspace(workspace);

  // Someone who joined after the rotation holds only the new workspace key.
  workspaceEpochs.shift();
  readAs(member);
  expect(await openDashboardContent(ref(), stored.revisions[0]!)).toEqual(content);
  expect((await openDashboardContent(ref(), stored.revisions[1]!)).title).toBe("Sales 2026");
});

test("saving a draft that another Tab saved first opens that dashboard", async () => {
  await save("personal");
  const first = stored.id;
  spyOn(mutations, "dashboards.create").mockImplementation(() => ({ id: first, created: false }));
  expect(await save("personal")).toBe(first);
  // The refused copy's keys are not mistaken for the saved dashboard's.
  expect(await openDashboardContent(ref(), stored.revisions[0]!)).toEqual(content);
});

test("nothing is sealed for an audience the epoch does not prove", async () => {
  await save("shared", ["member"]);
  expect((await writableDashboardKey(stored.id)).epoch).toBe(1);
  stored.members = ["member", "other"];
  await expect(openDashboardForTurn(stored.id)).rejects.toThrow("Dashboard key binding failed");
  expect(stored.epochs).toHaveLength(1);
});
