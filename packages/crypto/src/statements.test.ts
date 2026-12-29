import { describe, expect, it } from "vitest";
import { equalBytes, utf8 } from "./encoding";
import {
  acpAgentDefinitionStatement,
  acpBindingStatement,
  chatKeyBindingStatement,
  recoveryWrapperStatement,
  rosterStatement,
  skillSettingsStatement,
  toolApprovalStatement,
  toolGrantStatement,
} from "./statements";
import { sign, signingMessage, signingPublicKeyFromSeed, verify } from "./signatures";

const receipt = { chatE2eeId: "object", scope: "shared" as const, creatorId: "creator" };

it("binds Settings permission to one target, request, time and exact operation", () => {
  const permission = {
    workspaceId: "ws",
    workerId: "w",
    directory: "/repo",
    requestId: "r",
    issuedAt: 1,
    input: '{"tool":"discover_skills","scope":"project"}',
  };
  const signed = skillSettingsStatement(permission);
  for (const change of [
    { workspaceId: "other" },
    { workerId: "other" },
    { directory: "/other" },
    { requestId: "other" },
    { issuedAt: 2 },
    { input: '{"tool":"discover_skills","scope":"user"}' },
    { input: '{"tool":"trash_skill"}' },
  ]) {
    expect(skillSettingsStatement({ ...permission, ...change })).not.toEqual(signed);
  }
});

const approval = {
  workspaceId: "ws",
  chatId: "chat",
  workerId: "worker",
  directory: "/repo",
  tool: "bash",
  toolCallId: "call",
  input: utf8('{"command":"ls"}'),
  approvedAt: 1_700_000_000_000,
  receipt: { ...receipt, keyId: "epoch-key" },
};

describe("tool authorization statements", () => {
  it("binds an approval to every scope field, the input, the approval time and the receipt key", () => {
    const base = toolApprovalStatement(approval);
    const variants = [
      { ...approval, chatId: "other" },
      { ...approval, workerId: "other" },
      { ...approval, directory: "/other" },
      { ...approval, tool: "edit" },
      { ...approval, toolCallId: "other" },
      { ...approval, input: utf8('{"command":"rm"}') },
      { ...approval, approvedAt: approval.approvedAt + 1 },
      { ...approval, receipt: null },
      { ...approval, receipt: { ...approval.receipt, keyId: "other-key" } },
      { ...approval, receipt: { ...approval.receipt, chatE2eeId: "other-object" } },
      { ...approval, receipt: { ...approval.receipt, scope: "workspace" as const } },
      { ...approval, receipt: { ...approval.receipt, creatorId: "other-creator" } },
    ];
    for (const variant of variants) {
      expect(equalBytes(toolApprovalStatement(variant), base)).toBe(false);
    }
  });

  it("signs a grant's tools independent of order, its issuance time and its receipt audience", () => {
    const grant = {
      workspaceId: "ws",
      chatId: "chat",
      workerId: "worker",
      directory: "/repo",
      tools: ["read", "bash"],
      issuedAt: 1,
      receipt,
    };
    expect(
      equalBytes(
        toolGrantStatement(grant),
        toolGrantStatement({ ...grant, tools: ["bash", "read"] }),
      ),
    ).toBe(true);
    for (const variant of [
      { ...grant, issuedAt: 2 },
      { ...grant, skillScopes: ["user"] },
      { ...grant, receipt: null },
      { ...grant, receipt: { ...receipt, creatorId: "other-creator" } },
      { ...grant, receipt: { ...receipt, scope: "personal" as const } },
    ]) {
      expect(equalBytes(toolGrantStatement(grant), toolGrantStatement(variant))).toBe(false);
    }
    const scoped = toolGrantStatement({ ...grant, skillScopes: ["user", "project"] });
    expect(scoped).toEqual(toolGrantStatement({ ...grant, skillScopes: ["project", "user"] }));
    expect(scoped).not.toEqual(toolGrantStatement({ ...grant, skillScopes: ["project"] }));
    expect(toolGrantStatement({ ...grant, skillScopes: [] })).toEqual(toolGrantStatement(grant));
  });

  it("binds the sandbox execution target without changing host statement bytes", () => {
    const hostApproval = toolApprovalStatement({ ...approval, executionTarget: "host" });
    expect(equalBytes(hostApproval, toolApprovalStatement(approval))).toBe(true);
    expect(
      equalBytes(toolApprovalStatement({ ...approval, executionTarget: "sandbox" }), hostApproval),
    ).toBe(false);
    const grant = {
      workspaceId: "ws",
      chatId: "chat",
      workerId: "worker",
      directory: "/repo",
      tools: ["read"],
      issuedAt: 1,
      receipt,
    };
    expect(
      equalBytes(
        toolGrantStatement({ ...grant, executionTarget: "host" }),
        toolGrantStatement(grant),
      ),
    ).toBe(true);
    expect(
      equalBytes(
        toolGrantStatement({ ...grant, executionTarget: "sandbox" }),
        toolGrantStatement(grant),
      ),
    ).toBe(false);
  });
});

describe("ACP sandbox statements", () => {
  const definition = {
    agentId: "agent",
    name: "Agent",
    command: "agent",
    args: [] as string[],
    env: [] as { name: string; value: string }[],
    enabled: true,
    source: "custom" as const,
  };
  const sandbox = {
    kit: "shell",
    command: "agent",
    args: ["--acp"],
    network: ["api.example.com"],
  };

  it("covers the sandbox block while host-only definitions keep legacy bytes", () => {
    const base = acpAgentDefinitionStatement({ workspaceId: "ws", issuedAt: 1, definition });
    expect(
      equalBytes(
        acpAgentDefinitionStatement({
          workspaceId: "ws",
          issuedAt: 1,
          definition: { ...definition, sandbox: undefined },
        }),
        base,
      ),
    ).toBe(true);
    for (const changed of [
      { ...sandbox, kit: "claude" },
      { ...sandbox, command: "other" },
      { ...sandbox, args: [] },
      { ...sandbox, network: [] },
      { ...sandbox, credentialBinding: { secret: "api", host: "api.example.com" } },
    ]) {
      expect(
        equalBytes(
          acpAgentDefinitionStatement({
            workspaceId: "ws",
            issuedAt: 1,
            definition: { ...definition, sandbox: changed },
          }),
          base,
        ),
      ).toBe(false);
    }
  });

  it("binds the sandbox backend in session bindings without changing host bytes", () => {
    const binding = {
      workspaceId: "ws",
      chatId: "chat",
      chatE2eeId: "object",
      creatorUserId: "creator",
      workerId: "worker",
      agentId: "agent",
      profile: "native",
      cwd: "/repo",
      scope: "personal" as const,
      members: [] as string[],
      version: 1,
    };
    const host = acpBindingStatement(binding);
    expect(equalBytes(acpBindingStatement({ ...binding, backend: "host" }), host)).toBe(true);
    expect(equalBytes(acpBindingStatement({ ...binding, backend: "sandbox" }), host)).toBe(false);
  });
});

describe("chat recipient bindings", () => {
  it("authenticates the exact chat and audience, independently of shared member ordering", async () => {
    const seed = new Uint8Array(32).fill(7);
    const publicKey = await signingPublicKeyFromSeed(seed);
    const input = {
      chatId: "private-chat",
      workspaceId: "workspace",
      chatE2eeId: "crypto-object",
      epoch: 1,
      keyId: "epoch-key",
      suite: 1,
      publicKey: new Uint8Array(1216).fill(3),
      scope: "shared" as const,
      creatorId: "creator",
      members: ["reader-b", "reader-a"],
    };
    const signature = await sign(seed, chatKeyBindingStatement(input));
    expect(
      await verify(
        publicKey,
        chatKeyBindingStatement({
          ...input,
          members: ["reader-a", "reader-b", "reader-a"],
        }),
        signature,
      ),
    ).toBe(true);
    for (const changed of [
      { ...input, chatId: "other-chat" },
      { ...input, workspaceId: "other-workspace" },
      { ...input, chatE2eeId: "other-object" },
      { ...input, epoch: 2 },
      { ...input, keyId: "other-key" },
      { ...input, publicKey: new Uint8Array(1216).fill(4) },
      { ...input, scope: "personal" as const },
      { ...input, creatorId: "other-creator" },
      { ...input, members: ["reader-a", "outsider"] },
    ]) {
      expect(await verify(publicKey, chatKeyBindingStatement(changed), signature)).toBe(false);
    }
    expect(() =>
      chatKeyBindingStatement({
        ...input,
        members: Array.from({ length: 1001 }, (_, i) => `reader-${i}`),
      }),
    ).toThrow("Too many chat members");
  });
});

describe("recovery wrapper statement", () => {
  const input = {
    userId: "user",
    keyId: "key",
    wrapper: new Uint8Array(79).fill(1),
    previousWrapperHash: new Uint8Array(32).fill(2),
  };

  it("binds the user, identity, new wrapper and the wrapper it replaces", async () => {
    const seed = new Uint8Array(32).fill(5);
    const publicKey = await signingPublicKeyFromSeed(seed);
    const signature = await sign(seed, recoveryWrapperStatement(input));
    expect(await verify(publicKey, recoveryWrapperStatement(input), signature)).toBe(true);
    for (const changed of [
      { ...input, userId: "other" },
      { ...input, keyId: "other" },
      { ...input, wrapper: new Uint8Array(79).fill(3) },
      { ...input, previousWrapperHash: new Uint8Array(32) },
    ]) {
      expect(await verify(publicKey, recoveryWrapperStatement(changed), signature)).toBe(false);
    }
    expect(() =>
      recoveryWrapperStatement({ ...input, previousWrapperHash: new Uint8Array(31) }),
    ).toThrow();
  });

  it("cannot be confused with another statement over the same parts", () => {
    const statement = recoveryWrapperStatement(input);
    const parts = [utf8(input.userId), utf8(input.keyId), input.wrapper, input.previousWrapperHash];
    expect(equalBytes(statement, signingMessage("radium/v1/recovery-wrapper", ...parts))).toBe(
      true,
    );
    expect(equalBytes(statement, signingMessage("radium/v1/roster", ...parts))).toBe(false);
    expect(
      equalBytes(statement, rosterStatement({ workspaceId: input.userId, body: input.wrapper })),
    ).toBe(false);
  });
});
