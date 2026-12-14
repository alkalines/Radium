import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpAgentDefinition, AcpBackend, AcpProfile } from "contracts/acp/contract";
import { AcpHost } from "./host.js";
import {
  SandboxManager,
  type EnsureSandboxInput,
  type RunSandboxExecInput,
  type SandboxKind,
} from "../sandbox/manager.js";
import type { GatewayKey, GatewayKeyStore } from "../auth/gateway.js";
import {
  definition,
  environment,
  fakeTrust,
  scriptPath,
  SignedTransport,
  signedBinding,
  until,
} from "./test-pairing.js";

/*
 * The host against a real stdio agent and a paired Worker's world (`test-pairing.ts`): commands
 * arrive sealed and signed, and everything the host writes is opened with the chat key here.
 * Config, commands and titles reach viewers only through frames and sealed patches.
 */

const PROMPT = (text: string) => ({
  kind: "prompt" as const,
  prompt: [{ type: "text" as const, text }],
});

class MemoryGatewayKeys implements GatewayKeyStore {
  value: GatewayKey | null = null;
  saves = 0;
  async get() {
    return this.value;
  }
  async set(value: GatewayKey) {
    this.value = value;
    this.saves++;
  }
  async delete() {
    this.value = null;
  }
}

const hosts: AcpHost[] = [];
const directories: string[] = [];

/** A paired Worker's server; `warm` chats stream frames, cold ones keep output local. */
async function newTransport(
  options: { warm?: boolean; profile?: AcpProfile; backend?: AcpBackend } = {},
) {
  const env = await environment();
  const profile = options.profile ?? "native";
  const backend = options.backend ?? "host";
  const transport = new SignedTransport(
    env,
    await signedBinding(env, { profile, backend }),
    profile,
    backend,
  );
  transport.warm = options.warm ?? true;
  return transport;
}

const gatewayEnvRows = [
  { name: "OPENAI_API_KEY", value: "{{gateway.key}}" },
  { name: "OPENAI_BASE_URL", value: "{{gateway.url}}" },
  { name: "OPENAI_MODEL", value: "{{gateway.model}}" },
  { name: "GATEWAY_MODELS", value: "{{gateway.models}}" },
];

async function startGateway(
  transport: SignedTransport,
  keys: MemoryGatewayKeys,
  agent: AcpAgentDefinition = definition(),
  options: {
    env?: { name: string; value: string }[];
    sandbox?: SandboxManager;
    origin?: string;
  } = {},
) {
  await transport.serve([
    {
      ...agent,
      gateway: { enabled: true, env: options.env ?? gatewayEnvRows },
    },
  ]);
  const host = new AcpHost(
    transport,
    {
      gateway: { url: options.origin ?? "https://radium.example", keys },
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    },
    fakeTrust(transport.env),
  );
  hosts.push(host);
  host.setAvailable(true);
  await until(() => transport.reports.length > 0);
  return host;
}

/** Records sandbox spawns and runs the in-sandbox command locally instead of through `sbx`. */
class FakeSandboxManager extends SandboxManager {
  ensured: EnsureSandboxInput[] = [];
  execs: RunSandboxExecInput[] = [];

  override async probe() {
    return { available: true };
  }

  override sandboxName(kind: SandboxKind, key: string): string {
    return `fake-${kind}-${key.replace(/[^a-z0-9-]/gi, "-").slice(0, 60)}`;
  }

  override async ensureSandbox(input: EnsureSandboxInput): Promise<string> {
    this.ensured.push(input);
    return input.name;
  }

  override execStdio(input: RunSandboxExecInput) {
    this.execs.push(input);
    return spawn(input.argv[0]!, input.argv.slice(1), {
      env: { ...process.env, ...input.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  override async removeSandbox(): Promise<boolean> {
    return true;
  }

  override async sweepOrphans(): Promise<string[]> {
    return [];
  }
}

/** Providers call records from one agent process, in call order. */
async function providerCalls(
  log: string,
  pid: number,
): Promise<{ call: string; [key: string]: unknown }[]> {
  return (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { call: string; pid: number })
    .filter((record) => record.pid === pid);
}

async function start(transport: SignedTransport, args: string[] = []) {
  await transport.serve([definition(args)]);
  const host = new AcpHost(transport, {}, fakeTrust(transport.env));
  hosts.push(host);
  host.setAvailable(true);
  const previousSyncs = transport.syncs.length;
  await until(
    () =>
      transport.reports.length > 0 &&
      transport.syncs.slice(previousSyncs).some((sync) => sync.finish),
  );
  return host;
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

describe("ACP host with real stdio agent", () => {
  it("serializes repeated pending notifications into one mint and saves the secret", async () => {
    const transport = await newTransport();
    const keys = new MemoryGatewayKeys();
    transport.gateway = { access: "pending", keyId: null };
    const gate = Promise.withResolvers<void>();
    transport.mintGate = gate.promise;
    await startGateway(transport, keys);
    await until(() => transport.mintCount === 1);
    transport.publishGateway({ access: "pending", keyId: null });
    transport.publishGateway({ access: "pending", keyId: null });
    gate.resolve();
    await until(() => keys.saves === 1);
    expect(transport.mintCount).toBe(1);
    expect(keys.value).toEqual({ keyId: "key-1", key: "gateway-secret-1" });
  });

  it("re-mints an active key whose local id does not match", async () => {
    const transport = await newTransport();
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "old-key", key: "old-secret" };
    transport.gateway = { access: "active", keyId: "different-key" };
    await startGateway(transport, keys);
    await until(() => keys.saves === 1);
    expect(transport.mintCount).toBe(1);
    expect(keys.value?.keyId).toBe("key-1");
  });

  it("tears down Gateway processes and fails running turns when access is turned off", async () => {
    const transport = await newTransport({ profile: "gateway" });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    const host = await startGateway(transport, keys);
    const command = await transport.add(PROMPT("slow"));
    await until(() => transport.binding.status === "running");
    const child = host["slots"].get("scripted:gateway")!.process!.child;
    transport.publishGateway({ access: "off", keyId: null });
    await until(() => transport.receipts.has(command) && child.signalCode !== null);
    expect(transport.receipts.get(command)).toMatchObject({
      status: "failed",
      error: "ACP_FAILED",
    });
    expect(transport.patches).toContainEqual(expect.objectContaining({ status: "failed" }));
    expect(transport.errors).toContain("Gateway access turned off");
    expect(keys.value).toBeNull();
    expect(host["slots"].get("scripted:gateway")?.process).toBeUndefined();
    expect(transport.mintCount).toBe(0);
  });

  it("runs native and Gateway profiles in separate processes with isolated expanded environments", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-gateway-"));
    directories.push(directory);
    const environmentPath = join(directory, "environment");
    const agent = definition();
    agent.args = [
      "-e",
      `
      import { runScriptedAgent } from ${JSON.stringify(scriptPath)};
      await Bun.write(${JSON.stringify(environmentPath)} + "-" + (process.env.GATEWAY_MODELS ? "gateway" : "native"),
        JSON.stringify({ key: process.env.OPENAI_API_KEY, url: process.env.OPENAI_BASE_URL,
          model: process.env.OPENAI_MODEL, models: process.env.GATEWAY_MODELS }));
      await runScriptedAgent();
    `,
    ];
    const transport = await newTransport({ warm: false });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    const host = await startGateway(transport, keys, agent);
    const native = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(native));
    await transport.bindChat("gateway-chat", "gateway");
    const gateway = await transport.add(PROMPT("hello"), "gateway-chat");
    await until(() => transport.receipts.has(gateway));
    expect(transport.receipts.get(gateway)?.status).toBe("done");
    const nativeProcess = host["slots"].get("scripted:native")!.process!;
    const gatewayProcess = host["slots"].get("scripted:gateway")!.process!;
    expect(nativeProcess.child.pid).not.toBe(gatewayProcess.child.pid);
    const nativeEnv: unknown = JSON.parse(await readFile(`${environmentPath}-native`, "utf8"));
    const gatewayEnv: unknown = JSON.parse(await readFile(`${environmentPath}-gateway`, "utf8"));
    expect(JSON.stringify(nativeEnv)).not.toContain("gateway-secret-1");
    expect(gatewayEnv).toEqual({
      key: "gateway-secret-1",
      url: "https://radium.example/api/openai/v1",
      model: "small",
      models: JSON.stringify({ small: { name: "Small", limit: { context: 32000, output: 4000 } } }),
    });
    expect(transport.reports).toHaveLength(1);
    expect(JSON.stringify([transport.reports, transport.writes])).not.toContain("gateway-secret-1");
  });

  it("fails a Gateway turn clearly when the workspace has no models", async () => {
    const transport = await newTransport({ profile: "gateway" });
    transport.gateway = { access: "active", keyId: "key-1" };
    transport.models = [];
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    await startGateway(transport, keys);
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)).toMatchObject({
      status: "failed",
      error: "ACP_FAILED",
    });
    expect(transport.errors).toContain("The workspace has no Gateway models.");
  });

  it("redirects a providers-capable agent to the Gateway with the key only in ACP headers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-redirect-"));
    directories.push(directory);
    const log = join(directory, "providers.jsonl");
    const environmentPath = join(directory, "environment");
    const agent = definition();
    agent.args = [
      "-e",
      `
      import { runScriptedAgent } from ${JSON.stringify(scriptPath)};
      await Bun.write(${JSON.stringify(environmentPath)}, JSON.stringify({
        key: process.env.OPENAI_API_KEY ?? null, models: process.env.GATEWAY_MODELS ?? null }));
      await runScriptedAgent({
        noDelete: true,
        providersLog: ${JSON.stringify(log)},
        providers: [
          { providerId: "openai", supported: ["openai"], required: false },
          { providerId: "extra", supported: ["azure"], required: false },
        ],
      });
      `,
    ];
    const transport = await newTransport({ profile: "gateway", warm: false });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    const host = await startGateway(transport, keys, agent, { env: [] });
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)?.status).toBe("done");
    const gatewayProcess = host["slots"].get("scripted:gateway")!.process!;
    const calls = await providerCalls(log, gatewayProcess.child.pid!);
    expect(calls.map((call) => call.call)).toEqual(["list", "set", "disable", "session/new"]);
    expect(calls[1]).toMatchObject({
      providerId: "openai",
      apiType: "openai",
      baseUrl: "https://radium.example/api/v1",
      headers: { Authorization: "Bearer gateway-secret-1", "x-api-key": "gateway-secret-1" },
    });
    expect(calls[2]).toMatchObject({ providerId: "extra" });
    // No Gateway secret in the redirected process's environment.
    expect(JSON.parse(await readFile(environmentPath, "utf8"))).toEqual({
      key: null,
      models: null,
    });
    // Probing listed providers but never set one: exactly one set overall, from the spawn.
    const all = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { call: string });
    expect(all.filter((call) => call.call === "set")).toHaveLength(1);
    expect(transport.reports[0]?.providers).toEqual([
      { providerId: "openai", supported: ["openai"], required: false },
      { providerId: "extra", supported: ["azure"], required: false },
    ]);
    expect(JSON.stringify(transport.reports)).not.toContain("gateway-secret-1");
  });

  it("fails a redirect spawn when a required provider cannot be redirected, never falling back", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-redirect-required-"));
    directories.push(directory);
    const log = join(directory, "providers.jsonl");
    const agent = definition([
      "--no-delete",
      "--providers",
      JSON.stringify([
        { providerId: "main", supported: ["bedrock"], required: true },
        { providerId: "openai", supported: ["openai"], required: false },
      ]),
      "--providers-log",
      log,
    ]);
    const transport = await newTransport({ profile: "gateway", warm: false });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    const host = await startGateway(transport, keys, agent, { env: [] });
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)).toMatchObject({
      status: "failed",
      error: "ACP_FAILED",
    });
    expect(transport.errors).toContain("A required provider cannot be redirected to the Gateway.");
    expect(host["slots"].get("scripted:gateway")?.process).toBeUndefined();
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { call: string });
    expect(calls.map((call) => call.call)).not.toContain("set");
    expect(calls.map((call) => call.call)).not.toContain("session/new");
  });

  it("fails a redirect spawn explicitly when providers/set is rejected", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-redirect-set-error-"));
    directories.push(directory);
    const log = join(directory, "providers.jsonl");
    const agent = definition([
      "--no-delete",
      "--providers",
      JSON.stringify([{ providerId: "openai", supported: ["openai"], required: false }]),
      "--providers-log",
      log,
      "--providers-set-error",
    ]);
    const transport = await newTransport({ profile: "gateway", warm: false });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    await startGateway(transport, keys, agent, { env: [] });
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)).toMatchObject({
      status: "failed",
      error: "ACP_FAILED",
    });
    expect(transport.errors).toContain("The agent rejected the Gateway provider configuration.");
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { call: string });
    expect(calls.map((call) => call.call)).not.toContain("session/new");
  });

  it("keeps the env-template Gateway profile when the definition has env rows", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-env-wins-"));
    directories.push(directory);
    const log = join(directory, "providers.jsonl");
    const environmentPath = join(directory, "environment");
    const agent = definition();
    agent.args = [
      "-e",
      `
      import { runScriptedAgent } from ${JSON.stringify(scriptPath)};
      await Bun.write(${JSON.stringify(environmentPath)}, JSON.stringify({
        key: process.env.OPENAI_API_KEY ?? null, url: process.env.OPENAI_BASE_URL ?? null }));
      await runScriptedAgent({
        noDelete: true,
        providersLog: ${JSON.stringify(log)},
        providers: [{ providerId: "openai", supported: ["openai"], required: false }],
      });
      `,
    ];
    const transport = await newTransport({ profile: "gateway", warm: false });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    await startGateway(transport, keys, agent);
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)?.status).toBe("done");
    expect(JSON.parse(await readFile(environmentPath, "utf8"))).toEqual({
      key: "gateway-secret-1",
      url: "https://radium.example/api/openai/v1",
    });
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { call: string });
    expect(calls.map((call) => call.call)).not.toContain("set");
  });

  it("redirects a sandbox Gateway session over stdio without the key in its environment", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-sandbox-redirect-"));
    directories.push(directory);
    const log = join(directory, "providers.jsonl");
    const agent = definition();
    agent.sandbox = {
      kit: "shell",
      command: agent.command,
      args: [
        scriptPath,
        "--no-delete",
        "--providers",
        JSON.stringify([
          { providerId: "main", supported: ["anthropic", "bedrock"], required: false },
        ]),
        "--providers-log",
        log,
      ],
      network: ["gateway.example"],
    };
    const sandbox = new FakeSandboxManager();
    const transport = await newTransport({ profile: "gateway", backend: "sandbox", warm: false });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    await startGateway(transport, keys, agent, { env: [], sandbox });
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    expect(transport.receipts.get(command)?.status).toBe("done");
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            call: string;
            apiType?: string;
            baseUrl?: string;
            headers?: Record<string, string>;
          },
      );
    const set = calls.find((call) => call.call === "set");
    expect(set).toMatchObject({
      providerId: "main",
      apiType: "anthropic",
      baseUrl: "https://radium.example/api",
      headers: { Authorization: "Bearer gateway-secret-1", "x-api-key": "gateway-secret-1" },
    });
    // The Gateway host is reachable under the sandbox network policy; the key is in no exec env.
    expect(sandbox.ensured.some((input) => input.networkHosts?.includes("radium.example"))).toBe(
      true,
    );
    expect(sandbox.execs.length).toBeGreaterThan(0);
    expect(
      sandbox.execs.every((exec) => !JSON.stringify(exec.env ?? {}).includes("gateway-secret-1")),
    ).toBe(true);
  });

  it("discovers defaults with a temporary session and deletes it before indexing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-defaults-"));
    directories.push(directory);
    const store = join(directory, "sessions.json");
    const transport = await newTransport({ warm: false });
    const host = await start(transport, ["--store", store]);
    expect(transport.reports[0]?.defaults?.config?.options).toContainEqual(
      expect.objectContaining({ id: "model", currentValue: "scripted-small" }),
    );
    expect(transport.reports[0]?.defaults?.commands?.length).toBeGreaterThan(0);
    const state = JSON.parse(await readFile(store, "utf8"));
    expect(state.sessions).toEqual([]);
    expect(transport.binding.sessionId).toBeNull();
    expect(transport.indexed.size).toBe(0);
    expect(transport.syncs.at(-1)?.finish).toEqual({ count: 0, truncated: false });
    await host.close();
    transport.reports = [];
    const reports = transport.reportCount;
    await start(transport, ["--store", store]);
    expect(transport.reportCount).toBe(reports + 1);
  });

  it("never discovers defaults for an agent without deletion support", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-no-delete-"));
    directories.push(directory);
    const store = join(directory, "sessions.json");
    const transport = await newTransport({ warm: false });
    await start(transport, ["--store", store, "--no-delete"]);
    expect(transport.reports[0]?.capabilities.delete).toBe(false);
    expect(transport.reports[0]?.defaults).toBeUndefined();
    await expect(readFile(store, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(transport.indexed.size).toBe(0);
  });

  it("syncs agent sessions by diff and writes no upserts on an unchanged second sync", async () => {
    const transport = await newTransport();
    await start(transport);
    const prompt = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(prompt));
    const first = await transport.add({ kind: "sync_sessions", agentId: "scripted" });
    await until(() => transport.receipts.has(first));
    expect(transport.receipts.get(first)?.status).toBe("done");
    expect([...transport.indexed.values()]).toMatchObject([
      { sessionId: transport.binding.sessionId, cwd: tmpdir(), updatedAt: expect.any(Number) },
    ]);
    expect(transport.syncs.flatMap((sync) => sync.upserts)).toHaveLength(1);
    const writes = transport.syncs.length;
    const second = await transport.add({ kind: "sync_sessions", agentId: "scripted" });
    await until(() => transport.receipts.has(second));
    expect(transport.syncs.slice(writes).flatMap((sync) => sync.upserts)).toEqual([]);
    expect(transport.syncs.slice(writes).flatMap((sync) => sync.removals)).toEqual([]);
    expect(transport.syncs.at(-1)?.finish).toEqual({ count: 1, truncated: false });
  });

  it("publishes no plaintext session title in the index", async () => {
    const transport = await newTransport();
    await start(transport);
    const prompt = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(prompt));
    const sync = await transport.add({ kind: "sync_sessions", agentId: "scripted" });
    await until(() => transport.receipts.has(sync));
    const entries = transport.syncs.flatMap((write) => write.upserts);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry).not.toHaveProperty("title");
  });

  it("keeps a running turn on its old definition and uses the replacement for the next prompt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-redefine-"));
    directories.push(directory);
    const transport = await newTransport();
    const store = join(directory, "sessions.json");
    await start(transport, ["--store", store]);
    const running = await transport.add(PROMPT("permission"));
    await until(() => transport.opened.length === 1);
    const reportCount = transport.reportCount;
    await transport.serve([
      { ...definition(["--store", store, "--require-auth"]), name: "Changed agent" },
    ]);
    await until(() => transport.reportCount > reportCount);
    expect(transport.receipts.has(running)).toBe(false);
    await transport.answer(0, { kind: "permission", optionId: "allow_once" });
    await until(() => transport.receipts.has(running));
    expect(transport.receipts.get(running)?.status).toBe("done");
    const next = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(next));
    expect(transport.receipts.get(next)).toMatchObject({ status: "failed", error: "ACP_FAILED" });
    expect(transport.errors).toContain("Sign in to Changed agent");
  });

  it("fails a new prompt with Agent removed after its definition is deleted", async () => {
    const transport = await newTransport();
    await start(transport);
    const first = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(first));
    const reportCount = transport.reportCount;
    await transport.serve([]);
    await until(() => transport.reportCount > reportCount);
    expect(transport.reports).toEqual([]);
    const next = await transport.add(PROMPT("hello again"));
    await until(() => transport.receipts.has(next));
    expect(transport.receipts.get(next)).toMatchObject({ status: "failed", error: "ACP_FAILED" });
    expect(transport.errors).toContain("Agent removed");
  });

  it("re-probes definitions when the Worker reconnects", async () => {
    const transport = await newTransport();
    const host = await start(transport);
    const count = transport.reportCount;
    host.setAvailable(false);
    host.setAvailable(true);
    await until(() => transport.reportCount > count);
    expect(transport.reports[0]?.status).toBe("ready");
  });

  it("recovers claimed commands once, before following any state", async () => {
    const transport = await newTransport();
    await start(transport);
    expect(transport.recovered).toBe(1);
  });

  it("relays a prompt and durable lifecycle, applies pre-session choices and agent title/config updates", async () => {
    const transport = await newTransport();
    await start(transport);
    // Choices made before the session exists arrive as signed commands; the Session opens for them.
    const model = await transport.add({
      kind: "set_config",
      configId: "model",
      value: "scripted-large",
    });
    const mode = await transport.add({ kind: "set_mode", modeId: "plan" });
    await until(() => transport.receipts.has(model) && transport.receipts.has(mode));
    expect(transport.receipts.get(model)?.status).toBe("done");
    expect(transport.receipts.get(mode)?.status).toBe("done");
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    await until(() => transport.ops().some((op) => op.op === "turn.end"));
    expect(transport.receipts.get(command)?.status).toBe("done");
    expect(transport.binding.sessionId).toBeTruthy();
    expect(transport.config()?.options.find((option) => option.id === "model")?.currentValue).toBe(
      "scripted-large",
    );
    expect(transport.config()?.modes?.currentModeId).toBe("plan");
    expect(transport.patches.map((patch) => patch.status).filter(Boolean)).toEqual([
      "running",
      "idle",
    ]);
    // Titles are sealed; config and commands never leave in a patch.
    expect(transport.titles.length).toBeGreaterThan(0);
    for (const patch of transport.patches) {
      expect(patch).not.toHaveProperty("title");
      expect(patch).not.toHaveProperty("config");
      expect(patch).not.toHaveProperty("commands");
    }
    expect(transport.patches.some((patch) => patch.usage)).toBe(true);
    expect(transport.ops().some((op) => op.op === "item.upsert" && op.item.kind === "tool")).toBe(
      true,
    );
    expect(transport.ops().some((op) => op.op === "item.upsert" && op.item.kind === "plan")).toBe(
      true,
    );
    expect(transport.frames.some(({ frame }) => frame.kind === "snapshot")).toBe(true);
  });

  it("translates a drafted Gateway slug to the agent's prefixed choice on a Gateway session", async () => {
    const agent = definition(["--model-choices", JSON.stringify(["radium/small", "radium/large"])]);
    const transport = await newTransport({ profile: "gateway" });
    transport.gateway = { access: "active", keyId: "key-1" };
    const keys = new MemoryGatewayKeys();
    keys.value = { keyId: "key-1", key: "gateway-secret-1" };
    await startGateway(transport, keys, agent);
    const model = await transport.add({ kind: "set_config", configId: "model", value: "large" });
    await until(() => transport.receipts.has(model));
    expect(transport.receipts.get(model)?.status).toBe("done");
    const command = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(command));
    await until(() => transport.ops().some((op) => op.op === "turn.end"));
    expect(transport.config()?.options.find((option) => option.id === "model")?.currentValue).toBe(
      "radium/large",
    );
  });

  it("reports each turn's model and its share of the cumulative agent cost", async () => {
    const transport = await newTransport();
    await start(transport);
    const model = await transport.add({
      kind: "set_config",
      configId: "model",
      value: "scripted-large",
    });
    await until(() => transport.receipts.has(model));
    const first = await transport.add(PROMPT("one"));
    await until(() => transport.receipts.has(first));
    const second = await transport.add(PROMPT("two"));
    await until(() => transport.receipts.has(second));

    const turns = transport.patches.flatMap((patch) => (patch.turn ? [patch.turn] : []));
    expect(turns.map((turn) => turn.command)).toEqual([first, second]);
    expect(turns.map((turn) => turn.model?.id)).toEqual(["scripted-large", "scripted-large"]);
    // The agent reports 0.001 then 0.002 cumulatively; each turn is charged only its share.
    for (const turn of turns) {
      expect(turn.cost?.currency).toBe("USD");
      expect(turn.cost?.amount).toBeCloseTo(0.001);
    }
  });

  it("round trips permission and form decisions through durable interactions", async () => {
    const transport = await newTransport();
    await start(transport);
    const permission = await transport.add(PROMPT("permission"));
    await until(() => transport.opened.length === 1);
    expect(transport.opened[0]?.request.kind).toBe("permission");
    await transport.answer(0, { kind: "permission", optionId: "allow_once" });
    await until(() => transport.receipts.has(permission));
    expect(transport.resolved[0]).toEqual({
      interactionId: transport.opened[0]!.id,
      status: "resolved",
    });
    expect(JSON.stringify(transport.ops())).toContain("allow_once");
    const question = await transport.add(PROMPT("question"));
    await until(() => transport.opened.length === 2);
    expect(transport.opened[1]?.request).toMatchObject({
      kind: "elicitation",
      mode: "form",
      required: ["color", "confirm"],
    });
    await transport.answer(1, {
      kind: "elicitation",
      action: "accept",
      content: [
        { name: "color", value: "blue" },
        { name: "confirm", value: true },
      ],
    });
    await until(() => transport.receipts.has(question));
    expect(transport.receipts.get(question)?.status).toBe("done");
    expect(JSON.stringify(transport.ops())).toContain("blue");
  });

  it("cancels a running slow prompt without waiting for it to finish, including open requests", async () => {
    const transport = await newTransport();
    await start(transport);
    const slow = await transport.add(PROMPT("slow"));
    await until(() => transport.binding.status === "running");
    const cancel = await transport.add({ kind: "cancel" });
    await until(() => transport.receipts.has(slow) && transport.receipts.has(cancel));
    expect(transport.patches.at(-1)).toMatchObject({ status: "idle", stopReason: "cancelled" });
    const permission = await transport.add(PROMPT("permission"));
    await until(() => transport.opened.length === 1);
    await transport.add({ kind: "cancel" });
    await until(() => transport.receipts.has(permission));
    expect(transport.resolved).toContainEqual({
      interactionId: transport.opened[0]!.id,
      status: "cancelled",
    });
  });

  it("fails a crashed turn and lazily reloads the persisted session on the next command", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-crash-"));
    directories.push(directory);
    const transport = await newTransport();
    await start(transport, ["--store", join(directory, "sessions.json")]);
    const crash = await transport.add(PROMPT("crash"));
    await until(() => transport.receipts.has(crash));
    expect(transport.receipts.get(crash)).toMatchObject({ status: "failed", error: "ACP_FAILED" });
    expect(transport.patches).toContainEqual(expect.objectContaining({ status: "failed" }));
    expect(transport.errors).toContain("Agent process exited");
    const next = await transport.add(PROMPT("hello again"));
    await until(() => transport.receipts.has(next));
    expect(transport.receipts.get(next)?.status).toBe("done");
    expect(transport.patches.some((patch) => patch.history === "full")).toBe(true);
  });

  it("never reloads under a running turn and reloads an evicted timeline only for history", async () => {
    const transport = await newTransport();
    const host = await start(transport);
    const slow = await transport.add(PROMPT("slow"));
    await until(() => transport.binding.status === "running");
    const local = host["sessions"].get("chat")!;
    const { timeline, relay } = local;
    timeline.needsReload = true;
    const history = () =>
      transport.add({ kind: "history", epoch: transport.epoch, before: 1, limit: 10 });
    const reloads = () => transport.patches.filter((patch) => patch.history === "full").length;
    const during = await Promise.all([
      history(),
      transport.add({ kind: "set_mode", modeId: "default" }),
    ]);
    await until(() => during.every((command) => transport.receipts.has(command)));
    expect(local.timeline).toBe(timeline);
    expect(local.relay).toBe(relay);
    expect(reloads()).toBe(0);
    await transport.add({ kind: "cancel" });
    await until(() => transport.receipts.has(slow));
    // Over the memory cap, prompts keep using the open session instead of replaying it.
    const prompt = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.get(prompt)?.status === "done");
    expect(local.timeline).toBe(timeline);
    expect(reloads()).toBe(0);
    const reload = await history();
    await until(() => transport.receipts.has(reload));
    expect(reloads()).toBe(1);
    // A reloaded timeline that is still over the cap cannot recover more by loading again.
    local.timeline.needsReload = true;
    const again = await history();
    await until(() => transport.receipts.has(again));
    expect(reloads()).toBe(1);
  });

  it("rebuilds warm history by loading the actual persistent agent store after host restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-acp-load-"));
    directories.push(directory);
    const args = ["--store", join(directory, "sessions.json")];
    const transport = await newTransport();
    const first = await start(transport, args);
    const command = await transport.add(PROMPT("persistent hello"));
    await until(() => transport.receipts.has(command));
    await first.close();
    const previousEpoch = transport.epoch;
    transport.clearFrames();
    transport.reports = [];
    await start(transport, args);
    await until(() => transport.epoch > previousEpoch && transport.frames.length > 0);
    expect(transport.patches.some((patch) => patch.history === "full")).toBe(true);
    expect(JSON.stringify(transport.ops())).toContain("persistent hello");
    expect(transport.frames[0]?.frame.kind).toBe("snapshot");
  });

  it("ends a warm session the agent no longer knows instead of leaving viewers waiting", async () => {
    const transport = await newTransport();
    await transport.adoptSession("lost-session");
    await start(transport);
    await until(() => transport.patches.some((patch) => patch.status === "ended"));
    expect(transport.errors.some((error) => error.includes("no longer has this session"))).toBe(
      true,
    );
    expect(transport.frames).toEqual([]);
  });

  it("reports auth_required, authenticates, syncs sessions and handles refusal", async () => {
    const transport = await newTransport();
    await start(transport, ["--require-auth"]);
    expect(transport.reports[0]?.status).toBe("ready");
    expect(transport.reports[0]?.defaults).toBeUndefined();
    const denied = await transport.add(PROMPT("hello"));
    await until(() => transport.receipts.has(denied));
    expect(transport.reports[0]?.status).toBe("needs_auth");
    expect(transport.errors.some((error) => error.includes("Sign in to"))).toBe(true);
    const auth = await transport.add({
      kind: "authenticate",
      agentId: "scripted",
      methodId: "scripted",
    });
    await until(() => transport.receipts.has(auth));
    expect(transport.reports[0]?.status).toBe("ready");
    const refuse = await transport.add(PROMPT("refuse"));
    await until(() => transport.receipts.has(refuse));
    expect(transport.patches.at(-1)).toMatchObject({ status: "failed", stopReason: "refusal" });
    const sync = await transport.add({ kind: "sync_sessions", agentId: "scripted" });
    await until(() => transport.receipts.has(sync));
    expect([...transport.indexed.values()]).toMatchObject([
      { sessionId: transport.binding.sessionId },
    ]);
  });

  it("round trips URL consent, keeps cold output local, and snapshots again after warming", async () => {
    const transport = await newTransport({ warm: false });
    await start(transport);
    const command = await transport.add(PROMPT("link"));
    await until(() => transport.opened.length === 1);
    expect(transport.opened[0]?.request).toMatchObject({ kind: "elicitation", mode: "url" });
    await transport.answer(0, { kind: "elicitation", action: "accept", content: [] });
    await until(() => transport.receipts.has(command));
    expect(transport.frames).toEqual([]);
    transport.warm = true;
    transport.publishWarm();
    await until(() => transport.frames.length > 0);
    expect(transport.frames[0]?.frame.kind).toBe("snapshot");
    expect(transport.ops().some((op) => op.op === "item.upsert")).toBe(true);
    const previousEpoch = transport.epoch;
    transport.warm = false;
    transport.publishWarm();
    transport.warm = true;
    transport.publishWarm();
    await until(() => transport.epoch > previousEpoch);
    await until(() =>
      transport.frames.some(
        ({ epoch, frame }) => epoch > previousEpoch && frame.kind === "snapshot",
      ),
    );
  });

  it("runs config commands during a prompt and deletes only the selected persisted session", async () => {
    const transport = await newTransport();
    await start(transport);
    const slow = await transport.add(PROMPT("slow"));
    await until(() => transport.binding.status === "running");
    const config = await transport.add({
      kind: "set_config",
      configId: "model",
      value: "scripted-large",
    });
    await until(() => transport.receipts.has(config));
    expect(transport.receipts.has(slow)).toBe(false);
    await until(
      () =>
        transport.config()?.options.find((option) => option.id === "model")?.currentValue ===
        "scripted-large",
    );
    await transport.add({ kind: "cancel" });
    await until(() => transport.receipts.has(slow));
    const removed = await transport.add({
      kind: "delete",
      agentId: "scripted",
      profile: "native",
      cwd: tmpdir(),
      sessionId: transport.binding.sessionId!,
    });
    await until(() => transport.receipts.has(removed));
    const sync = await transport.add({ kind: "sync_sessions", agentId: "scripted" });
    await until(() => transport.receipts.has(sync));
    expect([...transport.indexed.values()]).toEqual([]);
  });

  it("cancels a running turn before closing its session and drops it locally", async () => {
    // A warm viewer would re-open the chat after the close; this test checks the local drop only.
    const transport = await newTransport({ warm: false });
    const host = await start(transport);
    const slow = await transport.add(PROMPT("slow"));
    await until(() => transport.binding.status === "running");
    const closed = await transport.add({
      kind: "close",
      agentId: "scripted",
      profile: "native",
      cwd: tmpdir(),
      sessionId: transport.binding.sessionId!,
    });
    await until(() => transport.receipts.has(closed) && transport.receipts.has(slow));
    expect(transport.receipts.get(closed)?.status).toBe("done");
    expect(transport.receipts.get(slow)?.status).toBe("done");
    expect(transport.patches).toContainEqual(expect.objectContaining({ stopReason: "cancelled" }));
    expect(host["sessions"].has("chat")).toBe(false);
  });

  it("replays the probed Codex and Claude request sequences against the set base", async () => {
    // A Gateway-shaped stub: records method/path/auth and answers 200 to everything.
    const requests: {
      method: string;
      path: string;
      authorization: string | null;
      apiKey: string | null;
    }[] = [];
    const stub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({
          method: req.method!,
          path: req.url!,
          authorization: Array.isArray(req.headers.authorization)
            ? (req.headers.authorization[0] ?? null)
            : (req.headers.authorization ?? null),
          apiKey: Array.isArray(req.headers["x-api-key"])
            ? (req.headers["x-api-key"][0] ?? null)
            : (req.headers["x-api-key"] ?? null),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    const listening = Promise.withResolvers<void>();
    stub.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    const address = stub.address();
    if (!address || typeof address === "string") throw new Error("stub gateway has no port");
    const origin = `http://127.0.0.1:${address.port}`;
    try {
      const cases = [
        {
          providers: [{ providerId: "openai", supported: ["openai"], required: false }],
          paths: [
            ["GET", "/api/v1/models"],
            ["POST", "/api/v1/responses"],
          ],
        },
        {
          providers: [{ providerId: "main", supported: ["anthropic", "bedrock"], required: false }],
          paths: [
            ["GET", "/api/v1/models?limit=1000"],
            ["POST", "/api/v1/messages"],
          ],
        },
      ];
      for (const { providers, paths } of cases) {
        requests.length = 0;
        const agent = definition([
          "--no-delete",
          "--providers",
          JSON.stringify(providers),
          "--providers-replay",
        ]);
        const transport = await newTransport({ profile: "gateway", warm: false });
        transport.gateway = { access: "active", keyId: "key-1" };
        const keys = new MemoryGatewayKeys();
        keys.value = { keyId: "key-1", key: "gateway-secret-1" };
        await startGateway(transport, keys, agent, { env: [], origin });
        const command = await transport.add(PROMPT("hello"));
        await until(() => transport.receipts.has(command));
        expect(transport.receipts.get(command)?.status).toBe("done");
        // The probed sequences: models list first, then the completion call, key in both
        // auth headers the agents forward (live-probed 2026-12-14, see design.md).
        expect(requests.map((r) => [r.method, r.path])).toEqual(paths);
        expect(requests.every((r) => r.authorization === "Bearer gateway-secret-1")).toBe(true);
        expect(requests.every((r) => r.apiKey === "gateway-secret-1")).toBe(true);
      }
    } finally {
      stub.close();
    }
  });
});
