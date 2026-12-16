import { describe, expect, test } from "bun:test";
import type { AcpSandboxReason } from "contracts/acp/contract";
import {
  agentAvailability,
  agentListed,
  builtInAgent,
  firstReadyWorker,
  restoreAgentId,
  sandboxReasonLabel,
  sessionAgentById,
  workspaceAgents,
  type SessionAgentDefinition,
  type SessionAgentRow,
  type SessionWorker,
} from "./agents";
import { readTabState } from "./tab-state";

const definition: SessionAgentDefinition = {
  id: "definition",
  agentId: "codex",
  name: "Codex",
  command: "codex",
  args: [],
  env: [],
  enabled: true,
  source: "custom",
  updatedAt: 0,
  authorization: { issuedAt: 0, signerKeyId: "key", signature: "signature" },
};
const now = 100_000;
function worker(
  workerId: string,
  lastSeenAt: number | null = now,
  access: SessionWorker["gateway"]["access"] = "off",
): SessionWorker {
  return {
    workerId,
    name: workerId,
    status: "active",
    identityEpoch: 1,
    createdAt: 0,
    lastSeenAt,
    tempDirectory: null,
    gateway: { access, telemetry: "workspace" },
  };
}
const gatewayEnv = [{ name: "OPENAI_BASE_URL", value: "{{gateway.url}}" }];
const gatewayDefinition: SessionAgentDefinition = {
  ...definition,
  gateway: { enabled: true, env: gatewayEnv },
};
const sandboxBlock = { kit: "shell", command: "codex", args: [], network: ["api.example.com"] };
const sandboxDefinition: SessionAgentDefinition = { ...definition, sandbox: sandboxBlock };
const gatewaySandboxDefinition: SessionAgentDefinition = {
  ...gatewayDefinition,
  sandbox: sandboxBlock,
};
type ReportSandbox = { available: boolean; reason?: AcpSandboxReason };
function report(
  worker: string,
  status: SessionAgentRow["status"] = "ready",
  sandbox?: ReportSandbox,
  providers?: SessionAgentRow["providers"],
): SessionAgentRow {
  return {
    workerId: worker,
    checkedAt: 0,
    agentId: "codex",
    name: "Codex",
    version: "1",
    source: "custom",
    status,
    capabilities: {
      loadSession: true,
      list: true,
      resume: false,
      close: false,
      delete: true,
      fork: false,
      logout: false,
      image: false,
      audio: false,
      embeddedContext: false,
      mcpHttp: false,
      mcpSse: false,
    },
    authMethods: [],
    ...(providers ? { providers } : {}),
    ...(sandbox ? { sandbox } : {}),
  };
}

describe("workspace ACP agent selection", () => {
  test("Radium stays first and every enabled definition appears without a Worker or report", () => {
    const agents = workspaceAgents(
      [definition, { ...definition, agentId: "disabled", enabled: false }],
      undefined,
      undefined,
    );
    expect(agents.map((agent) => agent.id)).toEqual(["radium", "acp:codex"]);
    expect(sessionAgentById("radium", agents)).toBe(builtInAgent);
    expect(sessionAgentById("acp:codex", agents)).toMatchObject({
      protocol: "acp",
      agentId: "codex",
    });
  });

  test("Worker changes keep the definition selected, even on a missing or failed installation", () => {
    for (const rows of [[], [report("two", "failed")], [report("two", "unavailable")]]) {
      const agents = workspaceAgents([definition], "two", rows);
      expect(sessionAgentById("acp:codex", agents).id).toBe("acp:codex");
    }
    expect(sessionAgentById("acp:missing", workspaceAgents([definition], undefined, []))).toBe(
      builtInAgent,
    );
    expect(
      sessionAgentById(
        "acp:codex",
        workspaceAgents([{ ...definition, enabled: false }], undefined, []),
      ),
    ).toBe(builtInAgent);
  });

  test("installation state is scoped to the selected Worker", () => {
    const agents = workspaceAgents([definition], "two", [
      report("one"),
      report("two", "needs_auth"),
    ]);
    expect(sessionAgentById("acp:codex", agents)).toMatchObject({
      installation: { workerId: "two", status: "needs_auth" },
    });
  });

  test("presence and report state matrix", () => {
    const agent = sessionAgentById("acp:codex", workspaceAgents([definition], undefined, []));
    for (const status of ["ready", "needs_auth", "unavailable", "failed"] as const) {
      const rows = [report("one", status)];
      expect(agentAvailability(agent, undefined, now, rows)).toBe("no_worker");
      expect(agentAvailability(agent, worker("one", now - 60_001), now, rows)).toBe("offline");
      expect(agentAvailability(agent, worker("one", null), now, rows)).toBe("offline");
      expect(agentAvailability(agent, worker("one"), now, rows)).toBe(
        status === "ready" ? "ready" : status === "needs_auth" ? "needs_auth" : "unavailable",
      );
    }
    expect(agentAvailability(agent, worker("one"), now, [])).toBe("unavailable");
    expect(
      agentAvailability(agent, { ...worker("one"), status: "revoked" }, now, [report("one")]),
    ).toBe("offline");
    expect(agentAvailability(builtInAgent, undefined, now)).toBe("ready");
  });

  test("auto-selection skips offline, revoked, missing and unauthenticated installations", () => {
    const agent = sessionAgentById("acp:codex", workspaceAgents([definition], undefined, []));
    const workers = [
      worker("offline", 0),
      { ...worker("revoked"), status: "revoked" as const },
      worker("missing"),
      worker("auth"),
      worker("ready"),
      worker("also-ready"),
    ];
    const rows = [
      report("offline"),
      report("revoked"),
      report("auth", "needs_auth"),
      report("ready"),
      report("also-ready"),
    ];
    expect(firstReadyWorker(agent, workers, rows, now)?.workerId).toBe("ready");
    expect(firstReadyWorker(agent, workers.slice(0, 4), rows, now)).toBeUndefined();
  });

  test("old Worker-qualified ids restore to the definition and recover their Worker", () => {
    expect(restoreAgentId("acp:one:codex")).toEqual({ id: "acp:codex", workerId: "one" });
    expect(restoreAgentId("acp:codex")).toEqual({ id: "acp:codex" });
    expect(restoreAgentId("acp::codex")).toEqual({ id: "radium" });
    expect(restoreAgentId("acp:one:codex:extra")).toEqual({ id: "radium" });
    expect(
      sessionAgentById("acp:one:codex", workspaceAgents([definition], "one", [])),
    ).toMatchObject({ id: "acp:codex" });
  });

  test("stored old draft ids migrate with Worker tools intact, without resetting storage", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    const stored = JSON.stringify({
      tab: {
        agentId: "acp:one:codex",
        draft: {
          workspaceId: "workspace",
          scope: "personal",
          worker: { workerId: "different", tools: ["read"] },
          project: null,
          tools: null,
        },
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage: { getItem: () => stored } },
    });
    try {
      expect(readTabState("tab")).toMatchObject({
        agentId: "acp:codex",
        draft: { worker: { workerId: "one", tools: ["read"] } },
      });
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("a Gateway profile adds its own entry, round-tripped by id", () => {
    expect(
      workspaceAgents(
        [
          { ...gatewayDefinition, gateway: { enabled: false, env: gatewayEnv } },
          { ...gatewayDefinition, agentId: "empty", gateway: { enabled: true, env: [] } },
          { ...gatewayDefinition, agentId: "disabled", enabled: false },
        ],
        undefined,
        [],
      ).map((agent) => agent.id),
    ).toEqual(["radium", "acp:codex", "acp:empty"]);

    const agents = workspaceAgents([gatewayDefinition], "one", [report("one")]);
    expect(agents.map((agent) => agent.id)).toEqual(["radium", "acp:codex", "acp-gateway:codex"]);
    expect(restoreAgentId("acp-gateway:codex")).toEqual({ id: "acp-gateway:codex" });
    expect(restoreAgentId("acp-gateway:")).toEqual({ id: "radium" });
    expect(restoreAgentId("acp-gateway:one:codex")).toEqual({ id: "radium" });
    expect(sessionAgentById("acp-gateway:codex", agents)).toMatchObject({
      protocol: "acp",
      agentId: "codex",
      profile: "gateway",
      name: "Codex · Gateway",
      installation: { workerId: "one" },
    });
    expect(sessionAgentById("acp:codex", agents)).toMatchObject({ profile: "native" });
    // The legacy Worker-qualified id still means the native profile.
    expect(sessionAgentById("acp:one:codex", agents)).toMatchObject({ profile: "native" });
    expect(sessionAgentById("acp-gateway:codex", workspaceAgents([definition], "one", []))).toBe(
      builtInAgent,
    );
  });

  test("Gateway entries are hidden where Gateway access is off", () => {
    const gateway = sessionAgentById(
      "acp-gateway:codex",
      workspaceAgents([gatewayDefinition], undefined, []),
    );
    const native = sessionAgentById(
      "acp:codex",
      workspaceAgents([gatewayDefinition], undefined, []),
    );
    expect(agentListed(native, worker("one"), [worker("one")])).toBe(true);
    expect(agentListed(builtInAgent, undefined, [])).toBe(true);
    expect(agentListed(gateway, worker("one"), [worker("one")])).toBe(false);
    expect(agentListed(gateway, worker("one", now, "pending"), [])).toBe(true);
    expect(agentListed(gateway, undefined, [worker("one"), worker("two")])).toBe(false);
    expect(agentListed(gateway, undefined, [worker("one"), worker("two", now, "active")])).toBe(
      true,
    );
    expect(
      agentListed(gateway, undefined, [
        { ...worker("revoked", now, "active"), status: "revoked" as const },
      ]),
    ).toBe(false);
    expect(agentAvailability(gateway, worker("one"), now, [report("one")])).toBe("gateway_off");
  });

  test("Gateway availability follows access, then the native report without sign-in", () => {
    const gateway = sessionAgentById(
      "acp-gateway:codex",
      workspaceAgents([gatewayDefinition], undefined, []),
    );
    expect(agentAvailability(gateway, undefined, now, [])).toBe("no_worker");
    expect(agentAvailability(gateway, worker("one", now, "pending"), now, [report("one")])).toBe(
      "gateway_pending",
    );
    for (const status of ["ready", "needs_auth", "unavailable", "failed"] as const) {
      expect(
        agentAvailability(gateway, worker("one", now, "active"), now, [report("one", status)]),
      ).toBe(status === "ready" || status === "needs_auth" ? "ready" : "unavailable");
    }
    expect(
      agentAvailability(gateway, worker("one", 0, "active"), now, [report("one", "ready")]),
    ).toBe("offline");
    const workers = [
      worker("off", now, "off"),
      worker("pending", now, "pending"),
      worker("auth", now, "active"),
    ];
    const rows = [report("off"), report("pending"), report("auth", "needs_auth")];
    expect(firstReadyWorker(gateway, workers, rows, now)?.workerId).toBe("auth");
  });

  test("a redirect Gateway entry comes from the Worker's reported providers", () => {
    const redirectDefinition: SessionAgentDefinition = {
      ...definition,
      gateway: { enabled: true, env: [] },
    };
    const providers = [{ providerId: "openai", supported: ["openai"], required: false }];
    const bedrockOnly = [{ providerId: "main", supported: ["bedrock"], required: true }];
    // No report, or only unsupported protocols: no redirect entry.
    expect(workspaceAgents([redirectDefinition], "one", []).map((agent) => agent.id)).toEqual([
      "radium",
      "acp:codex",
    ]);
    expect(
      workspaceAgents([redirectDefinition], "one", [
        report("one", "ready", undefined, bedrockOnly),
      ]).map((agent) => agent.id),
    ).toEqual(["radium", "acp:codex"]);

    const agents = workspaceAgents([redirectDefinition], "one", [
      report("one", "ready", undefined, providers),
    ]);
    expect(agents.map((agent) => agent.id)).toEqual(["radium", "acp:codex", "acp-gateway:codex"]);
    const gateway = sessionAgentById("acp-gateway:codex", agents);
    expect(gateway).toMatchObject({
      profile: "gateway",
      gatewayForm: "redirect",
      name: "Codex · Gateway",
    });
    // Hidden where Gateway access is off, like the env-form entry.
    expect(agentListed(gateway, worker("one"), [worker("one")])).toBe(false);
    expect(agentListed(gateway, worker("one", now, "active"), [])).toBe(true);
    // Available only where this Worker's agent reported a Gateway protocol.
    expect(
      agentAvailability(gateway, worker("one", now, "active"), now, [
        report("one", "ready", undefined, providers),
      ]),
    ).toBe("ready");
    expect(agentAvailability(gateway, worker("one", now, "active"), now, [report("one")])).toBe(
      "unavailable",
    );
    const workers = [worker("bare", now, "active"), worker("capable", now, "active")];
    const rows = [report("bare"), report("capable", "ready", undefined, providers)];
    expect(firstReadyWorker(gateway, workers, rows, now)?.workerId).toBe("capable");
    // Env rows keep the env form even when providers are also reported.
    const envAgents = workspaceAgents([gatewayDefinition], "one", [
      report("one", "ready", undefined, providers),
    ]);
    expect(sessionAgentById("acp-gateway:codex", envAgents)).toMatchObject({
      gatewayForm: "env",
    });
  });

  test("a redirect Gateway entry is offered when any Worker reports Gateway providers", () => {
    const redirectDefinition: SessionAgentDefinition = {
      ...definition,
      gateway: { enabled: true, env: [] },
    };
    const providers = [{ providerId: "openai", supported: ["openai"], required: false }];
    const bedrockOnly = [{ providerId: "main", supported: ["bedrock"], required: true }];
    const rows = [
      report("bare", "ready", undefined, bedrockOnly),
      report("capable", "ready", undefined, providers),
    ];
    for (const workerId of [undefined, "bare"]) {
      expect(
        workspaceAgents([redirectDefinition], workerId, rows).map((agent) => agent.id),
      ).toEqual(["radium", "acp:codex", "acp-gateway:codex"]);
    }
    const gateway = sessionAgentById(
      "acp-gateway:codex",
      workspaceAgents([redirectDefinition], "bare", rows),
    );
    expect(agentAvailability(gateway, worker("bare", now, "active"), now, rows)).toBe(
      "unavailable",
    );
    expect(agentAvailability(gateway, worker("capable", now, "active"), now, rows)).toBe("ready");
  });

  test("the redirect Gateway+sandbox combo follows sandbox availability", () => {
    const redirectSandbox: SessionAgentDefinition = {
      ...sandboxDefinition,
      gateway: { enabled: true, env: [] },
    };
    const providers = [{ providerId: "main", supported: ["anthropic"], required: false }];
    const agents = workspaceAgents([redirectSandbox], "one", [
      report("one", "ready", { available: true }, providers),
    ]);
    expect(agents.map((agent) => agent.id)).toContain("acp-gateway-sandbox:codex");
    const combo = sessionAgentById("acp-gateway-sandbox:codex", agents);
    expect(combo).toMatchObject({
      profile: "gateway",
      backend: "sandbox",
      gatewayForm: "redirect",
    });
    expect(
      agentAvailability(combo, worker("one", now, "active"), now, [
        report("one", "ready", { available: true }, providers),
      ]),
    ).toBe("ready");
    expect(
      agentAvailability(combo, worker("one", now, "active"), now, [
        report("one", "ready", { available: false }, providers),
      ]),
    ).toBe("sandbox_unavailable");
    expect(
      agentAvailability(combo, worker("one", now, "active"), now, [
        report("one", "ready", { available: true }),
      ]),
    ).toBe("unavailable");
  });

  test("a sandbox block adds sandbox entries beside the host and Gateway forms", () => {
    const agents = workspaceAgents([sandboxDefinition], undefined, []);
    expect(agents.map((agent) => agent.id)).toEqual(["radium", "acp:codex", "acp-sandbox:codex"]);
    expect(sessionAgentById("acp-sandbox:codex", agents)).toMatchObject({
      protocol: "acp",
      agentId: "codex",
      profile: "native",
      backend: "sandbox",
      name: "Codex · Sandbox",
    });
    expect(sessionAgentById("acp:codex", agents)).toMatchObject({ backend: "host" });

    const both = workspaceAgents([gatewaySandboxDefinition], undefined, []);
    expect(both.map((agent) => agent.id)).toEqual([
      "radium",
      "acp:codex",
      "acp-sandbox:codex",
      "acp-gateway:codex",
      "acp-gateway-sandbox:codex",
    ]);
    expect(sessionAgentById("acp-gateway-sandbox:codex", both)).toMatchObject({
      profile: "gateway",
      backend: "sandbox",
      name: "Codex · Gateway · Sandbox",
    });
    // A host-only definition gains no sandbox entry.
    expect(workspaceAgents([gatewayDefinition], undefined, []).map((agent) => agent.id)).toEqual([
      "radium",
      "acp:codex",
      "acp-gateway:codex",
    ]);
  });

  test("sandbox ids round-trip and malformed ones fall back to the built-in agent", () => {
    expect(restoreAgentId("acp-sandbox:codex")).toEqual({ id: "acp-sandbox:codex" });
    expect(restoreAgentId("acp-gateway-sandbox:codex")).toEqual({
      id: "acp-gateway-sandbox:codex",
    });
    expect(restoreAgentId("acp-sandbox:")).toEqual({ id: "radium" });
    expect(restoreAgentId("acp-gateway-sandbox:one:codex")).toEqual({ id: "radium" });
    const agents = workspaceAgents([gatewaySandboxDefinition], "one", []);
    expect(sessionAgentById("acp-sandbox:codex", agents)).toMatchObject({ backend: "sandbox" });
    expect(sessionAgentById("acp-sandbox:codex", workspaceAgents([definition], "one", []))).toBe(
      builtInAgent,
    );
  });

  test("sandbox availability follows the report's sandbox state, not the host probe", () => {
    const sandbox = sessionAgentById(
      "acp-sandbox:codex",
      workspaceAgents([sandboxDefinition], undefined, []),
    );
    const online = worker("one");
    expect(agentAvailability(sandbox, undefined, now, [])).toBe("no_worker");
    // The host binary can be missing while the sandbox works.
    expect(
      agentAvailability(sandbox, online, now, [report("one", "unavailable", { available: true })]),
    ).toBe("ready");
    expect(
      agentAvailability(sandbox, online, now, [
        report("one", "ready", { available: false, reason: "sandbox_too_old" }),
      ]),
    ).toBe("sandbox_too_old");
    expect(
      agentAvailability(sandbox, online, now, [report("one", "ready", { available: false })]),
    ).toBe("sandbox_unavailable");
    expect(agentAvailability(sandbox, online, now, [report("one")])).toBe("sandbox_unavailable");
    expect(agentAvailability(sandbox, online, now, [])).toBe("sandbox_unavailable");
    expect(
      agentAvailability(sandbox, worker("one", now - 60_001), now, [
        report("one", "ready", { available: true }),
      ]),
    ).toBe("offline");
    expect(
      firstReadyWorker(
        sandbox,
        [worker("bare"), online],
        [report("bare", "ready"), report("one", "unavailable", { available: true })],
        now,
      )?.workerId,
    ).toBe("one");

    expect(sandboxReasonLabel(undefined)).toBe("Install sbx on this Worker");
    expect(sandboxReasonLabel("sandbox_too_old")).toBe("sbx too old on this Worker");
    expect(sandboxReasonLabel("sandbox_binding_unavailable")).toBe(
      "Credential binding unavailable",
    );
  });

  test("the Gateway+sandbox combo is always labelled with the binding reason", () => {
    const combo = sessionAgentById(
      "acp-gateway-sandbox:codex",
      workspaceAgents([gatewaySandboxDefinition], undefined, []),
    );
    const available = [report("one", "ready", { available: true })];
    expect(agentAvailability(combo, worker("one", now, "active"), now, available)).toBe(
      "sandbox_binding_unavailable",
    );
    expect(agentAvailability(combo, worker("one", now, "off"), now, available)).toBe("gateway_off");
    expect(agentListed(combo, worker("one", now, "off"), [worker("one")])).toBe(false);
    expect(agentListed(combo, worker("one", now, "active"), [worker("one")])).toBe(true);
  });

  test("stored sandbox agent ids and execution targets survive a reload", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    const stored = JSON.stringify({
      tab: {
        agentId: "acp-sandbox:codex",
        draft: {
          workspaceId: "workspace",
          scope: "personal",
          worker: { workerId: "one", tools: ["read"], executionTarget: "sandbox" },
          project: null,
          tools: null,
        },
      },
      other: {
        agentId: "acp-gateway-sandbox:codex",
        draft: {
          workspaceId: "workspace",
          scope: "personal",
          worker: { workerId: "one", tools: [], executionTarget: "sideways" },
          project: null,
          tools: null,
        },
      },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage: { getItem: () => stored } },
    });
    try {
      expect(readTabState("tab")).toMatchObject({
        agentId: "acp-sandbox:codex",
        draft: { worker: { workerId: "one", tools: ["read"], executionTarget: "sandbox" } },
      });
      // An unknown target is not a valid selection, so the whole draft is discarded.
      expect(readTabState("other")).toMatchObject({ agentId: "acp-gateway-sandbox:codex" });
      expect(readTabState("other")?.draft).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });
});
