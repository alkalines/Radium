import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { acpAgentDefinitionError, type AcpAgentDefinition } from "contracts/acp/contract";
import { AcpAgentProcess, agentReport, probeAgent } from "./process.js";

vi.mock("node:child_process", async (original) => {
  const module = await original<typeof ChildProcess>();
  return { ...module, spawn: vi.fn(module.spawn) };
});

const bun = execFileSync("bun", ["-p", "process.execPath"], { encoding: "utf8" }).trim();
const script = fileURLToPath(new URL("./test-agent.ts", import.meta.url));
const definition: AcpAgentDefinition = {
  agentId: "scripted",
  name: "Owner's name",
  command: "bun",
  args: [script],
  env: [],
  enabled: true,
  source: "registry",
  icon: "https://example.com/icon.svg",
  version: "fallback",
};
const directories: string[] = [];
beforeEach(() => {
  vi.mocked(spawn).mockClear();
  // Vitest executes under Node; the Worker itself uses Bun's native PATH lookup.
  vi.stubGlobal("Bun", { which: vi.fn((command: string) => (command === "bun" ? bun : null)) });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

describe("ACP executable discovery", () => {
  it("reports a missing command unavailable without spawning", async () => {
    const report = await probeAgent({ ...definition, command: "missing-agent" });
    expect(Bun.which).toHaveBeenCalledWith("missing-agent");
    expect(report).toMatchObject({ status: "unavailable" });
    // Free-text reasons can carry local paths: a report never has one.
    expect(report).not.toHaveProperty("error");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports an absolute non-executable file unavailable without spawning", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-command-"));
    directories.push(directory);
    const command = join(directory, "agent");
    await writeFile(command, "not executable");
    await chmod(command, 0o600);
    expect(await probeAgent({ ...definition, command })).toMatchObject({ status: "unavailable" });
    expect(spawn).not.toHaveBeenCalled();
    expect(Bun.which).not.toHaveBeenCalled();
  });

  it("probes a present PATH command and preserves the definition's display metadata", async () => {
    const report = await probeAgent(definition);
    expect(spawn).toHaveBeenCalledOnce();
    expect(vi.mocked(spawn).mock.calls[0]?.[0]).toBe(bun);
    expect(report).toMatchObject({
      agentId: "scripted",
      name: "Owner's name",
      status: "ready",
      source: "registry",
      icon: definition.icon,
      capabilities: { loadSession: true },
    });
    expect(report.version).not.toBe("fallback");
    expect(agentReport(definition).version).toBe("fallback");
  });

  it("probes a providers-capable agent and reports its providers, listing without setting", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-providers-"));
    directories.push(directory);
    const log = join(directory, "providers.jsonl");
    const providers = [
      { providerId: "openai", supported: ["openai"], required: false },
      { providerId: "main", supported: ["anthropic", "bedrock"], required: true },
    ];
    const report = await probeAgent({
      ...definition,
      args: [script, "--providers", JSON.stringify(providers), "--providers-log", log],
    });
    expect(report).toMatchObject({ status: "ready", providers });
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { call: string });
    // The probe may list providers; it must never set one (no Gateway key exists at probe time).
    expect(calls.map((call) => call.call)).toEqual(["list"]);
  });

  it("reports an invalid definition failed with shared validation and never spawns", async () => {
    const invalid = { ...definition, env: [{ name: "PATH", value: "/tmp" }] };
    expect(await probeAgent(invalid)).toMatchObject({ status: "failed" });
    expect(acpAgentDefinitionError(invalid)).not.toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    expect(Bun.which).not.toHaveBeenCalled();
  });
});

describe("ACP agent process lifecycle", () => {
  it("terminates a child whose connection closed and stops only once it really exits", async () => {
    const exited = vi.fn();
    // The child closes its protocol stdout but would otherwise stay alive (interval in the child).
    const script = "require('node:fs').closeSync(1); setInterval(() => {}, 1000)";
    const agent = new AcpAgentProcess({ ...definition, args: ["-e", script] }, bun, {
      update: () => undefined,
      exited,
      permission: async () => ({ outcome: { outcome: "cancelled" } }),
      elicitation: async () => ({ action: "cancel" }),
    });
    await expect(agent.ready).rejects.toThrow("connection closed");
    expect(exited).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(agent.child.signalCode).toBe("SIGTERM"));
    await agent.stop();
    expect(exited).toHaveBeenCalledOnce();
  });
});
