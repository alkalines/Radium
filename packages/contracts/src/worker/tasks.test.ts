import { expect, test } from "bun:test";
import {
  workerEditResultSchema,
  workerSealedSkillReadSchema,
  skillResourceSchema,
  skillMutationSchema,
} from "./tasks";

test("nested guidance respects the text and encoded receipt budgets", () => {
  const read = { ok: true, output: "file" } as const;
  expect(workerEditResultSchema.parse(read)).toEqual(read);
  const entry = { path: "src/AGENTS.md", text: "é".repeat(16384) };
  const receipt = { ...read, instructions: [entry] };
  expect(workerEditResultSchema.parse(receipt)).toEqual(receipt);
  expect(
    workerEditResultSchema.safeParse({ ...receipt, output: "\n".repeat(90_000) }).success,
  ).toBe(false);
  expect(
    workerEditResultSchema.safeParse({
      ...read,
      instructions: [entry, { path: "lib/AGENTS.md", text: "a" }],
    }).success,
  ).toBe(false);
  for (const path of [
    "AGENTS.md",
    "/a/AGENTS.md",
    "a/../AGENTS.md",
    "C:/AGENTS.md",
    "a\\b/AGENTS.md",
    "a/file",
  ]) {
    expect(
      workerEditResultSchema.safeParse({ ...read, instructions: [{ path, text: "a" }] }).success,
    ).toBe(false);
  }
  expect(
    workerEditResultSchema.parse({ ...receipt, ok: false, code: "DENIED" }),
  ).not.toHaveProperty("instructions");
});

test("a read grant must explicitly cover the requested skill scope", () => {
  const authorization = {
    kind: "grant",
    tools: ["read"],
    issuedAt: 1,
    signature: "signature",
    signerKeyId: "key",
  };
  const request = {
    v: 1,
    workspaceId: "workspace",
    chatId: "chat",
    workerId: "worker",
    directory: "/repo",
    toolCallId: "call",
    stage: "read",
    operation: { tool: "discover_skills", scope: "user" },
    authorization,
  };
  expect(workerSealedSkillReadSchema.safeParse(request).success).toBe(false);
  for (const skillScopes of [["project"], ["user"]]) {
    expect(
      workerSealedSkillReadSchema.safeParse({
        ...request,
        authorization: { ...authorization, skillScopes },
      }).success,
    ).toBe(skillScopes.includes("user"));
  }
});

test("reject traversal and installer options before dispatch", () => {
  for (const resource of [
    "../secret",
    "scripts/../a",
    "assets/C:/file",
    "scripts//file",
    "references/..\\file",
  ]) {
    expect(skillResourceSchema.safeParse(resource).success).toBe(false);
  }
  const install = { tool: "install_skill", scope: "project", source: "owner/repo" } as const;
  expect(skillMutationSchema.parse(install)).toEqual(install);
  for (const extra of [
    { source: "--all" },
    { name: "-g" },
    { argv: ["--all"] },
    { source: "file:///tmp/repo" },
  ]) {
    expect(skillMutationSchema.safeParse({ ...install, ...extra }).success).toBe(false);
  }
});
