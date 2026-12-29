import { expect, it } from "vitest";

import { sign, signingPublicKeyFromSeed, verify } from "./signatures";
import {
  chatKeyBindingStatement,
  chatKeyStatement,
  dashboardKeyBindingStatement,
  dashboardKeyStatement,
} from "./statements";

const seed = new Uint8Array(32).fill(7);
const epoch = {
  workspaceId: "workspace",
  epoch: 1,
  keyId: "epoch-key",
  suite: 1,
  publicKey: new Uint8Array(1216).fill(3),
};
const audience = { scope: "shared" as const, creatorId: "creator", members: ["b", "a"] };

it("never accepts a chat key signature for a dashboard, or the reverse", async () => {
  const publicKey = await signingPublicKeyFromSeed(seed);
  // Identical ids everywhere, so only the labels tell the two apart.
  const pairs = [
    [
      chatKeyStatement({ ...epoch, chatE2eeId: "object" }),
      dashboardKeyStatement({ ...epoch, dashboardE2eeId: "object" }),
    ],
    [
      chatKeyBindingStatement({ ...epoch, ...audience, chatE2eeId: "object", chatId: "id" }),
      dashboardKeyBindingStatement({
        ...epoch,
        ...audience,
        dashboardE2eeId: "object",
        dashboardId: "id",
      }),
    ],
  ] as const;
  for (const [chat, dashboard] of pairs) {
    expect(await verify(publicKey, chat, await sign(seed, chat))).toBe(true);
    expect(await verify(publicKey, dashboard, await sign(seed, dashboard))).toBe(true);
    expect(await verify(publicKey, dashboard, await sign(seed, chat))).toBe(false);
    expect(await verify(publicKey, chat, await sign(seed, dashboard))).toBe(false);
  }
});

it("binds a dashboard epoch to its dashboard and audience", async () => {
  const publicKey = await signingPublicKeyFromSeed(seed);
  const input = { ...epoch, ...audience, dashboardE2eeId: "object", dashboardId: "id" };
  const signature = await sign(seed, dashboardKeyBindingStatement(input));
  const reordered = { ...input, members: ["a", "b", "a"] };
  expect(await verify(publicKey, dashboardKeyBindingStatement(reordered), signature)).toBe(true);
  for (const changed of [
    { ...input, dashboardId: "other" },
    { ...input, dashboardE2eeId: "other" },
    { ...input, workspaceId: "other" },
    { ...input, epoch: 2 },
    { ...input, scope: "workspace" as const },
    { ...input, creatorId: "other" },
    { ...input, members: ["a"] },
  ]) {
    expect(await verify(publicKey, dashboardKeyBindingStatement(changed), signature)).toBe(false);
  }
});
