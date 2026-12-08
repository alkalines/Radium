import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { readWorkerState, forgetWorkerState } from "./auth/state.js";
import { recoverPendingIdentity, setupWorker } from "./auth/enrollment.js";
import { requestMachineToken } from "./auth/token.js";
import { readSetupCode } from "./cli/prompt.js";
import { connectWorkerControl, type WorkerControlStatus } from "./control.js";
import { password } from "@clack/prompts";
import { consumeEditTasks } from "./tasks.js";
import { WorkerDirectoryEdits } from "./edit/directories.js";
import { startPresenceReporter } from "./presence.js";
import { AcpHost } from "./acp/host.js";
import { startLocalUsageSync } from "./usage/local-usage.js";
import { startMachineMetrics } from "./metrics/sampler.js";

vi.mock("./auth/state.js", () => ({
  defaultStateDirectory: () => "/test/worker",
  credentialStorage: vi.fn().mockResolvedValue("keyring"),
  readWorkerState: vi.fn(),
  forgetWorkerState: vi.fn(),
}));
vi.mock("./auth/enrollment.js", () => ({
  setupWorker: vi.fn(),
  recoverPendingIdentity: vi.fn(),
}));
vi.mock("./auth/token.js", () => ({
  requestMachineToken: vi.fn(),
}));
vi.mock("./control.js", () => ({ connectWorkerControl: vi.fn() }));
vi.mock("./tasks.js", () => ({
  serverTaskTransport: vi.fn(),
  consumeEditTasks: vi.fn(() => ({
    refresh: vi.fn(),
    setAvailable: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  })),
}));
vi.mock("./presence.js", () => ({
  prepareTempDirectory: vi.fn().mockResolvedValue("/tmp/radium"),
  startPresenceReporter: vi.fn(() => ({ setAvailable: vi.fn(), close: vi.fn() })),
}));
vi.mock("./acp/transport.js", () => ({ serverAcpTransport: vi.fn(() => ({})) }));
vi.mock("./acp/host.js", () => ({
  AcpHost: vi.fn(function () {
    return { setAvailable: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
  }),
}));
vi.mock("./usage/local-usage.js", () => ({
  serverLocalUsageTransport: vi.fn(() => ({})),
  startLocalUsageSync: vi.fn(() => ({ setAvailable: vi.fn(), close: vi.fn() })),
}));
vi.mock("./metrics/sampler.js", () => ({
  startMachineMetrics: vi.fn(() => ({ setAvailable: vi.fn(), close: vi.fn() })),
}));
vi.mock("./metrics/transport.js", () => ({
  serverMachineMetricsTransport: vi.fn(() => ({})),
}));
vi.mock("./auth/gateway.js", () => ({ createGatewayKeyStore: vi.fn(() => ({})) }));
vi.mock("./e2ee/trust.js", () => ({
  serverTrustTransport: vi.fn(() => ({ refresh: vi.fn() })),
  WorkerTrust: {
    open: vi.fn(async () => ({
      workerId: "worker-id",
      roster: vi.fn().mockResolvedValue(undefined),
    })),
  },
}));
vi.mock("@clack/prompts", () => ({
  password: vi.fn(),
  isCancel: vi.fn(() => false),
  cancel: vi.fn(),
  spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
  select: vi.fn(),
  intro: vi.fn(),
  confirm: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const diagnostics = () => ({
  socketConnected: false,
  authenticated: false,
  identityAvailable: false,
  tokenExchangePending: false,
  connectionRetries: 0,
});

/** A paired, enrolled Worker as `readWorkerState` returns it. */
const paired = {
  setup: { serverUrl: "https://radium.example" },
  identity: { workerId: "worker-id" },
  e2ee: { keyId: "e2ee-key" },
};

/** A control connection whose client records presence reports. */
function controlConnection(overrides: Record<string, unknown> = {}) {
  return {
    client: { worker: { reportPresence: { mutate: vi.fn().mockResolvedValue(undefined) } } },
    onNotice: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    diagnostics,
    ...overrides,
  } as never;
}

describe("Worker CLI credential lifecycle", () => {
  it("adds a setup code piped on stdin without logging it", async () => {
    const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const inputDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("one-time-secret\n"));
        controller.close();
      },
    });
    vi.stubGlobal("Bun", { stdin: { stream: vi.fn(() => stream) } });
    try {
      await runCli(["add-token", "--state-dir", "/test/custom"]);
    } finally {
      if (inputDescriptor) Object.defineProperty(process.stdin, "isTTY", inputDescriptor);
      else Reflect.deleteProperty(process.stdin, "isTTY");
    }
    expect(setupWorker).toHaveBeenCalledWith("/test/custom", "one-time-secret");
    expect(output.mock.calls.flat().join(" ")).not.toContain("one-time-secret");
  });

  it("uses the masked prompt for interactive setup", async () => {
    const inputDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const outputDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    vi.mocked(password).mockResolvedValue("one-time-secret");
    try {
      await expect(readSetupCode()).resolves.toBe("one-time-secret");
    } finally {
      if (inputDescriptor) Object.defineProperty(process.stdin, "isTTY", inputDescriptor);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (outputDescriptor) Object.defineProperty(process.stdout, "isTTY", outputDescriptor);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
    expect(password).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Paste the setup code from Chatroom → Workers" }),
    );
  });

  it("refreshes pending identity without printing the access token", async () => {
    const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const pending = { setup: { serverUrl: "https://radium.example" } };
    const completed = { ...pending, identity: { workerId: "worker-id" } };
    vi.mocked(readWorkerState).mockResolvedValue(pending as never);
    vi.mocked(recoverPendingIdentity).mockResolvedValue(completed as never);
    vi.mocked(requestMachineToken).mockResolvedValue({
      token: "access-secret",
      expiresAt: 2_000_000_000_000,
    });
    await runCli(["refresh"]);
    expect(recoverPendingIdentity).toHaveBeenCalledWith("/test/worker", pending);
    expect(requestMachineToken).toHaveBeenCalledWith(completed);
    expect(output.mock.calls.flat().join(" ")).toContain("Authentication succeeded");
    expect(output.mock.calls.flat().join(" ")).not.toContain("access-secret");
  });

  it("reports local status without exchanging credentials", async () => {
    vi.mocked(requestMachineToken).mockClear();
    const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(readWorkerState).mockResolvedValue(null);
    await runCli(["status"]);
    expect(output).toHaveBeenCalledWith("Worker is not configured.");
    expect(requestMachineToken).not.toHaveBeenCalled();
  });

  it("reports file storage without exposing the hydrated private key", async () => {
    const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(readWorkerState).mockResolvedValue({
      credentialStoreMode: "file",
      setup: { serverUrl: "https://radium.example" },
      identity: { workerId: "worker-id", workspaceId: "workspace-id" },
      privateKey: { d: "private-secret" },
    } as never);
    await runCli(["status"]);
    const messages = output.mock.calls.flat().join(" ");
    expect(messages).toContain("protected file (not encrypted at rest)");
    expect(output).toHaveBeenCalledWith("Server: https://radium.example");
    expect(messages).not.toContain("private-secret");
  });

  it("forgets credentials using the explicit non-interactive confirmation", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(forgetWorkerState).mockClear();
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      await expect(runCli(["forget"])).rejects.toThrow("Use --yes");
      expect(forgetWorkerState).not.toHaveBeenCalled();
    }
    await runCli(["forget-token", "--yes", "--state-dir", "/test/custom"]);
    expect(forgetWorkerState).toHaveBeenCalledWith("/test/custom");
  });

  it("rejects secrets as CLI arguments and flags for the wrong command", async () => {
    await expect(runCli(["setup", "secret"])).rejects.toThrow("Unsupported");
    await expect(runCli(["setup", "--setup-file", "/test/setup"])).rejects.toThrow("Unsupported");
    await expect(runCli(["start", "--setup-file", "/test/setup"])).rejects.toThrow("Unsupported");
    await expect(runCli(["status", "--yes"])).rejects.toThrow("Unsupported");
    await expect(runCli(["start", "--port", "3001"])).rejects.toThrow("Unsupported");
    await expect(runCli(["setup", "--edit-root", "/project"])).rejects.toThrow("Unsupported");
    await expect(runCli(["start", "--edit-root", "/project"])).rejects.toThrow("Unsupported");
  });

  it("accepts a leading package-script separator without losing state options", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(readWorkerState).mockResolvedValue(null);
    await runCli(["--", "status", "--", "--state-dir", "/test/custom"]);
    expect(readWorkerState).toHaveBeenCalledWith("/test/custom");
  });

  it("rejects invisible terminal prompts when stdout is redirected", async () => {
    const inputDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const outputDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    try {
      await expect(runCli([])).rejects.toThrow("Choose a command");
      await expect(runCli(["setup"])).rejects.toThrow("stdout is redirected");
      await expect(runCli(["forget"])).rejects.toThrow("Use --yes");
    } finally {
      if (inputDescriptor) Object.defineProperty(process.stdin, "isTTY", inputDescriptor);
      else Reflect.deleteProperty(process.stdin, "isTTY");
      if (outputDescriptor) Object.defineProperty(process.stdout, "isTTY", outputDescriptor);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  it.each([false, true])(
    "runs outbound-only and closes control on shutdown (failure: %s)",
    async (fails) => {
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.mocked(readWorkerState).mockResolvedValue(paired as never);
      vi.mocked(recoverPendingIdentity).mockResolvedValue(paired as never);
      const serve = vi.fn(() => {
        throw new Error("Worker must not start an HTTP server");
      });
      vi.stubGlobal("Bun", { serve });
      const close = fails
        ? vi.fn().mockRejectedValue(new Error("close failed"))
        : vi.fn().mockResolvedValue(undefined);
      vi.mocked(connectWorkerControl).mockClear();
      vi.mocked(connectWorkerControl).mockReturnValue(controlConnection({ close }));
      const running = runCli(["start"]);
      const completion = fails
        ? expect(running).rejects.toThrow("close failed")
        : expect(running).resolves.toBeUndefined();
      await vi.waitFor(() => expect(consumeEditTasks).toHaveBeenCalled());
      process.emit("SIGTERM");
      await completion;
      expect(close).toHaveBeenCalled();
      expect(serve).not.toHaveBeenCalled();
    },
  );

  it("refuses to start an unpaired Worker and points to pair", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const unpaired = { ...paired, e2ee: undefined };
    vi.mocked(readWorkerState).mockResolvedValue(unpaired as never);
    vi.mocked(recoverPendingIdentity).mockResolvedValue(unpaired as never);
    vi.mocked(connectWorkerControl).mockClear();
    vi.mocked(consumeEditTasks).mockClear();
    await expect(runCli(["start"])).rejects.toThrow("radium-worker pair");
    expect(connectWorkerControl).not.toHaveBeenCalled();
    expect(consumeEditTasks).not.toHaveBeenCalled();
    // There is no plaintext mode to opt into.
    await expect(runCli(["start", "--allow-plaintext"])).rejects.toThrow("Unsupported");
  });

  it("consumes sealed tasks, serves ACP and local usage on start, routes notices and drains them before closing control", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(readWorkerState).mockResolvedValue(paired as never);
    vi.mocked(recoverPendingIdentity).mockResolvedValue(paired as never);
    const tasks = {
      refresh: vi.fn(),
      setAvailable: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(consumeEditTasks).mockReturnValue(tasks);
    vi.mocked(consumeEditTasks).mockClear();
    const connection = controlConnection() as unknown as {
      client: { worker: { reportPresence: { mutate: ReturnType<typeof vi.fn> } } };
      onNotice: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    };
    vi.mocked(connectWorkerControl).mockImplementation((_state, onStatus) => {
      onStatus({ status: "connected", worker: {} as never });
      return connection as never;
    });
    const running = runCli(["start"]);
    await vi.waitFor(() => expect(consumeEditTasks).toHaveBeenCalled());
    expect(vi.mocked(consumeEditTasks).mock.calls[0]?.[1]).toBeInstanceOf(WorkerDirectoryEdits);
    expect(tasks.setAvailable).toHaveBeenLastCalledWith(true);
    const presence = vi.mocked(startPresenceReporter).mock.results.at(-1)!.value;
    expect(presence.setAvailable).toHaveBeenLastCalledWith(true);
    const acp = vi.mocked(AcpHost).mock.results.at(-1)!.value;
    expect(acp.setAvailable).toHaveBeenLastCalledWith(true);
    // Gateway-profile agents reach the Gateway at the Worker's server origin.
    expect(vi.mocked(AcpHost).mock.calls.at(-1)?.[1]).toMatchObject({
      gateway: { url: "https://radium.example/api/openai/v1" },
    });
    const localUsage = vi.mocked(startLocalUsageSync).mock.results.at(-1)!.value;
    expect(localUsage.setAvailable).toHaveBeenLastCalledWith(true);
    const machineMetrics = vi.mocked(startMachineMetrics).mock.results.at(-1)!.value;
    expect(vi.mocked(startMachineMetrics).mock.calls.at(-1)?.[1].workerId).toBe("worker-id");
    expect(vi.mocked(startMachineMetrics).mock.calls.at(-1)?.[1].intervalMs).toBeGreaterThanOrEqual(
      10_000,
    );
    expect(machineMetrics.setAvailable).toHaveBeenLastCalledWith(true);
    await vi.mocked(startPresenceReporter).mock.calls.at(-1)![0]();
    expect(connection.client.worker.reportPresence.mutate).toHaveBeenCalledWith({
      tempDirectory: "/tmp/radium",
      sandbox: expect.objectContaining({ available: expect.any(Boolean), kit: "shell" }),
    });

    const notify = connection.onNotice.mock.calls[0]![0] as (notice: string) => void;
    notify("trust");
    expect(tasks.refresh).not.toHaveBeenCalled();
    notify("tasks");
    notify("sync");
    expect(tasks.refresh).toHaveBeenCalledTimes(2);

    process.emit("SIGTERM");
    await running;
    expect(tasks.close).toHaveBeenCalledTimes(1);
    expect(presence.close).toHaveBeenCalledTimes(1);
    expect(localUsage.close).toHaveBeenCalledTimes(1);
    expect(machineMetrics.close).toHaveBeenCalledTimes(1);
    expect(machineMetrics.close.mock.invocationCallOrder[0]).toBeLessThan(
      connection.close.mock.invocationCallOrder[0]!,
    );
    expect(acp.close).toHaveBeenCalledTimes(1);
    expect(acp.close.mock.invocationCallOrder[0]).toBeLessThan(
      connection.close.mock.invocationCallOrder[0]!,
    );
    expect(tasks.close.mock.invocationCallOrder[0]).toBeLessThan(
      connection.close.mock.invocationCallOrder[0]!,
    );
  });

  it("prints deduplicated, actionable disconnect reasons without exposing auth details", async () => {
    const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(readWorkerState).mockResolvedValue(paired as never);
    vi.mocked(recoverPendingIdentity).mockResolvedValue(paired as never);
    let reportStatus: ((status: WorkerControlStatus) => void) | undefined;
    vi.mocked(connectWorkerControl).mockImplementation((_state, onStatus) => {
      reportStatus = onStatus;
      return controlConnection();
    });

    const running = runCli(["start"]);
    await vi.waitFor(() => expect(consumeEditTasks).toHaveBeenCalled());
    reportStatus?.({ status: "disconnected", reason: "token_http_failed" });
    reportStatus?.({ status: "disconnected", reason: "token_http_failed" });
    reportStatus?.({ status: "disconnected", reason: "verifier_auth_rejected" });
    reportStatus?.({ status: "disconnected", reason: "identity_unavailable" });
    reportStatus?.({ status: "disconnected", reason: "transport" });

    process.emit("SIGTERM");
    await running;

    const messages = output.mock.calls.flat().join("\n");
    expect(
      output.mock.calls.flat().filter((message) => String(message).includes("token_http_failed")),
    ).toHaveLength(1);
    expect(messages).toContain("run `refresh` to test token issuance");
    expect(messages).toContain("Worker issuer keys");
    expect(messages).toContain("Chatroom → Workers");
    expect(messages).toContain("network, proxy, or firewall");
    expect(messages).not.toContain("Convex");
  });

  it("reports stalled startup stages and stops diagnostics after shutdown", async () => {
    vi.useFakeTimers();
    const output = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(readWorkerState).mockResolvedValue(paired as never);
    vi.mocked(recoverPendingIdentity).mockResolvedValue(paired as never);
    const snapshot = vi.fn(diagnostics);
    vi.mocked(connectWorkerControl).mockImplementation((_state, report) => {
      report({ status: "disconnected", reason: "connecting" });
      return controlConnection({ diagnostics: snapshot });
    });
    const running = runCli(["start"]);
    await vi.waitFor(() => expect(output).toHaveBeenCalledWith("Worker control connecting."));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(output.mock.calls.flat().join("\n")).toContain(
      "socket=closed, auth=pending, identity=pending, tokenExchange=idle, socketRetries=0",
    );
    process.emit("SIGTERM");
    await running;
    const calls = snapshot.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(snapshot).toHaveBeenCalledTimes(calls);
  });
});
