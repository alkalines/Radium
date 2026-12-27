import { describe, expect, test } from "bun:test";

import { answersAutomatically, draftToSave, hasOtherReaders } from "./automation";

const allow = { createDashboards: "allow", editDashboards: "allow" } as const;
const ask = { createDashboards: "ask", editDashboards: "ask" } as const;
const alone = { policy: allow, isUnlocked: true, otherReaders: false, isOwnTurn: true };
const finished = { isAbort: false, isDisconnect: false, isError: false, finishReason: "stop" };
const draft = (id: string) => ({ id, title: id, program: 'root = Text("1")', sources: [] });
const metadata = { dashboardDrafts: [draft("first"), draft("last")] };

describe("answering prompts", () => {
  test("a chat that becomes shared goes back to asking", () => {
    const chat = { scope: "personal" as const, creatorId: "me", members: [] };
    const answers = (readers: Parameters<typeof hasOtherReaders>[0]) =>
      answersAutomatically({ ...alone, otherReaders: hasOtherReaders(readers, "me") });
    expect(answers(chat)).toBe(true);
    expect(answers({ ...chat, scope: "shared", members: ["you"] })).toBe(false);
    expect(answers({ ...chat, scope: "workspace" })).toBe(false);
    // Someone picked for another person's chat is not its only reader.
    expect(answers({ scope: "shared", creatorId: "you", members: ["me"] })).toBe(false);
  });

  test("a locked device, the default policy and a policy still loading all ask", () => {
    expect(answersAutomatically({ ...alone, isUnlocked: false })).toBe(false);
    expect(answersAutomatically({ ...alone, policy: ask })).toBe(false);
    expect(answersAutomatically({ ...alone, policy: undefined })).toBe(false);
    const createOnly = { ...allow, editDashboards: "ask" } as const;
    expect(answersAutomatically({ ...alone, policy: createOnly })).toBe(false);
  });
});

describe("saving drafts", () => {
  test("a finished reply saves its last draft only", () => {
    expect(draftToSave(metadata, finished, alone)?.id).toBe("last");
    expect(draftToSave({}, finished, alone)).toBeUndefined();
  });

  test("a stopped, failed, disconnected, paused or cut-off reply saves nothing", () => {
    for (const end of [
      { isAbort: true },
      { isDisconnect: true },
      { isError: true },
      { finishReason: "tool-calls" },
      { finishReason: "length" },
      { finishReason: undefined },
    ]) {
      expect(draftToSave(metadata, { ...finished, ...end }, alone)).toBeUndefined();
    }
  });

  test("editing allowed alone, or a locked device, leaves the draft to its Save button", () => {
    const editOnly = { ...allow, createDashboards: "ask" } as const;
    expect(draftToSave(metadata, finished, { ...alone, policy: editOnly })).toBeUndefined();
    expect(draftToSave(metadata, finished, { ...alone, isUnlocked: false })).toBeUndefined();
  });

  test("in a shared chat only the sender's browser saves the draft", () => {
    const shared = { ...alone, otherReaders: true };
    expect(draftToSave(metadata, finished, shared)?.id).toBe("last");
    expect(draftToSave(metadata, finished, { ...shared, isOwnTurn: false })).toBeUndefined();
  });
});
