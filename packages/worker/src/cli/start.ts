import { recoverPendingIdentity } from "../auth/enrollment.js";
import { readWorkerState } from "../auth/state.js";
import {
  connectWorkerControl,
  type WorkerControlConnection,
  type WorkerControlDisconnectReason,
  type WorkerControlStatus,
} from "../control.js";
import { WorkerProtocolError, warnIfInsecureOrigin } from "../protocol.js";
import {
  consumeEditTasks,
  serverTaskTransport,
  type EditExecutor,
  type TaskConsumer,
} from "../tasks.js";
import { WorkerDirectoryEdits } from "../edit/directories.js";
import { createBashExecutor } from "../bash/service.js";
import { SandboxManager, resolveSandboxConfig } from "../sandbox/manager.js";
import { SandboxBashExecutor, SandboxEditExecutor } from "../sandbox/native.js";
import { prepareTempDirectory, startPresenceReporter, type PresenceReporter } from "../presence.js";
import { createGatewayKeyStore } from "../auth/gateway.js";
import { serverAcpTransport } from "../acp/transport.js";
import { AcpHost } from "../acp/host.js";
import {
  serverLocalUsageTransport,
  startLocalUsageSync,
  type LocalUsageSync,
} from "../usage/local-usage.js";
import { LocalAiManager, type HardwareDevice } from "local-ai";
import type { MachineMetricGpu } from "contracts/worker/metrics";
import { LocalAiConfig } from "../local-ai/config.js";
import { bindWorkerSudoCredentialStore, createWorkerCredentialStore } from "../auth/credentials.js";
import { LocalAiHost, storedSudoRunner } from "../local-ai/host.js";
import { serverLocalAiTransport } from "../local-ai/transport.js";
import { createGpuCollector } from "../metrics/gpu.js";
import { createMemoryCollector } from "../metrics/memory.js";
import { resolveMachineMetricsIntervalMs } from "../metrics/config.js";
import { startMachineMetrics, type MachineMetricsSampler } from "../metrics/sampler.js";
import { serverMachineMetricsTransport } from "../metrics/transport.js";
import type { CliOptions } from "./options.js";
import { storageDescription } from "./prompt.js";
import { serverTrustTransport, WorkerTrust } from "../e2ee/trust.js";

const DISCONNECT_GUIDANCE: Record<WorkerControlDisconnectReason, string> = {
  connecting: "Opening the server connection.",
  token_http_failed:
    "Could not obtain an access token from the configured server. Check server availability and run `refresh` to test token issuance.",
  verifier_auth_rejected:
    "The server rejected an access token it issued. Check that the server's Worker issuer keys did not change and the clocks agree; `refresh` tests issuance only.",
  identity_unavailable:
    "The server does not admit this local Worker identity (revoked, or enrolled elsewhere). Check the Worker status in Chatroom → Workers; `status` and `refresh` inspect local state and token issuance.",
  transport:
    "The server connection is down. Check the configured server URL and network, proxy, or firewall connectivity.",
  shutdown: "The Worker control connection has stopped.",
};

const UNPAIRED_GUIDANCE =
  "This Worker is not paired, so it cannot verify who sends its commands. Create a pairing code in Chatroom → Workers and run `radium-worker pair`, then start again.";

/**
 * Per-device GPU figures for the local-AI hardware snapshot: the metrics collector's devices
 * with a measured total, bounded to the report cap. Devices without one are dropped rather
 * than reported at zero, so a missing probe degrades to the aggregate, never to fake devices.
 */
function hardwareDevices(gpu: MachineMetricGpu | undefined): HardwareDevice[] | undefined {
  if (gpu?.available !== true) return undefined;
  const devices = gpu.devices.flatMap((device) =>
    device.vramTotalBytes === undefined
      ? []
      : [
          {
            index: device.index,
            ...(device.model !== undefined ? { name: device.model } : {}),
            ...(device.vendor !== undefined ? { vendor: device.vendor } : {}),
            vramTotalBytes: device.vramTotalBytes,
            ...(device.vramUsedBytes !== undefined ? { vramUsedBytes: device.vramUsedBytes } : {}),
          },
        ],
  );
  return devices.length > 0 ? devices.slice(0, 16) : undefined;
}

/** Recover local enrollment, then serve sealed tasks over the authenticated outbound connection. */
export async function startWorker(options: CliOptions): Promise<void> {
  let state = await readWorkerState(options.stateDirectory);
  if (!state) throw new WorkerProtocolError("Worker is not configured; run setup first");

  state = await recoverPendingIdentity(options.stateDirectory, state);
  // Every command must carry the owner's signature, which only a paired Worker can verify.
  if (!state.e2ee) throw new WorkerProtocolError(UNPAIRED_GUIDANCE);
  warnIfInsecureOrigin(state.setup.serverUrl);
  console.info(storageDescription(state.credentialStoreMode));

  let control: WorkerControlConnection | undefined;
  let editor: EditExecutor | undefined;
  let tasks: TaskConsumer | undefined;
  let bash: ReturnType<typeof createBashExecutor> | undefined;
  let diagnosticsTimer: ReturnType<typeof setInterval> | undefined;
  let presence: PresenceReporter | undefined;
  let acp: AcpHost | undefined;
  let localAi: LocalAiHost | undefined;
  let localUsage: LocalUsageSync | undefined;
  let machineMetrics: MachineMetricsSampler | undefined;
  let sandboxManager: SandboxManager | undefined;
  const close = async () => {
    sandboxManager?.stopIdleSweep();
    clearInterval(diagnosticsTimer);
    presence?.close();
    localUsage?.close();
    machineMetrics?.close();
    try {
      await acp?.close();
      await localAi?.close();
      if (tasks) await tasks.close();
      else {
        await bash?.close();
        await editor?.close();
      }
    } finally {
      await control?.close();
    }
  };
  try {
    editor = new WorkerDirectoryEdits();
    bash = createBashExecutor();
    // One sandbox manager shared by presence, ACP and the native executors; naming is scoped by
    // the enrolled Worker id when the state file already carries it.
    const createdManager = new SandboxManager({
      workerId: state.identity?.workerId,
      stateDirectory: options.stateDirectory,
    });
    sandboxManager = createdManager;
    const sandboxConfig = resolveSandboxConfig(process.env);
    const sandboxEdit = new SandboxEditExecutor(createdManager, sandboxConfig);
    const sandboxBash = new SandboxBashExecutor(createdManager, sandboxConfig);
    const tempDirectory = await prepareTempDirectory();
    let previousStatusKey: string | undefined;
    control = connectWorkerControl(state, (status) => {
      tasks?.setAvailable(status.status === "connected");
      presence?.setAvailable(status.status === "connected");
      acp?.setAvailable(status.status === "connected");
      localAi?.setAvailable(status.status === "connected");
      localUsage?.setAvailable(status.status === "connected");
      machineMetrics?.setAvailable(status.status === "connected");
      const statusKey =
        status.status === "connected" ? "connected" : `disconnected:${status.reason}`;
      if (previousStatusKey === statusKey) return;
      previousStatusKey = statusKey;
      console.info(formatControlStatus(status));
    });
    const client = control.client;
    presence = startPresenceReporter(async () =>
      client.worker.reportPresence.mutate({
        tempDirectory,
        sandbox: await createdManager.capability(sandboxConfig),
      }),
    );
    // The Worker verifies every command against the pinned owner and the roster it signed.
    const trustTransport = serverTrustTransport(client);
    const trust = await WorkerTrust.open({
      stateDirectory: options.stateDirectory,
      state,
      transport: trustTransport,
    });
    if (!trust) throw new WorkerProtocolError(UNPAIRED_GUIDANCE);
    createdManager.setWorkerId(trust.workerId);
    // Background cron: native sandboxes idle over ten minutes are removed even when no further
    // sandbox task arrives (executor activity also sweeps, but must not be the only trigger).
    createdManager.startIdleSweep();
    console.info("End-to-end encryption: paired; commands must be signed by the workspace owner.");
    // Report an owner-key change, rollback or missing certification at startup (fixed messages).
    void trust.roster().catch(() => undefined);
    presence.setAvailable(previousStatusKey === "connected");
    diagnosticsTimer = setInterval(() => {
      if (!control || previousStatusKey === "connected") return;
      const diagnostics = control.diagnostics();
      console.info(
        `Worker connection pending: socket=${diagnostics.socketConnected ? "open" : "closed"}, auth=${diagnostics.authenticated ? "accepted" : "pending"}, identity=${diagnostics.identityAvailable ? "available" : "pending"}, tokenExchange=${diagnostics.tokenExchangePending ? "pending" : "idle"}, socketRetries=${diagnostics.connectionRetries}.`,
      );
    }, 15_000);
    tasks = consumeEditTasks(serverTaskTransport(client), editor, bash, trust, {
      edit: sandboxEdit,
      bash: sandboxBash,
    });
    const consumer = tasks;
    control.onNotice((notice) => {
      if (notice === "sync" || notice === "trust") trustTransport.refresh();
      if (notice === "sync" || notice === "tasks") consumer.refresh();
      if (notice === "sync" || notice === "local-ai") localAi?.refresh();
    });
    tasks.setAvailable(previousStatusKey === "connected");
    console.info("Worker edit and Bash task consumer enabled.");
    acp = new AcpHost(
      serverAcpTransport(client, control),
      {
        gateway: {
          // The Gateway origin; env templates get `${origin}/api/openai/v1` from the host.
          url: state.setup.serverUrl,
          keys: createGatewayKeyStore(options.stateDirectory),
        },
        sandbox: createdManager,
      },
      trust,
    );
    acp.setAvailable(previousStatusKey === "connected");
    localUsage = startLocalUsageSync(serverLocalUsageTransport(client));
    localUsage.setAvailable(previousStatusKey === "connected");
    console.info("Worker ACP host and local usage sync enabled.");
    // Shared GPU/memory collectors: the metrics sampler reports them on its cadence, and the
    // local-AI manager reads the same probes on demand so preflight/footer estimates know this
    // machine's VRAM/RAM instead of permanently degrading to unknown hardware.
    const gpuCollector = createGpuCollector();
    const memoryCollector = createMemoryCollector();
    // Machine-metrics sampling is advisory and emit-only: a sampler that cannot start (or a bad
    // cadence value, which the resolver never throws on) must never take tasks or ACP down.
    try {
      machineMetrics = startMachineMetrics(serverMachineMetricsTransport(client), {
        workerId: trust.workerId,
        intervalMs: resolveMachineMetricsIntervalMs(process.env),
        collectors: { gpu: gpuCollector, memory: memoryCollector },
      });
      machineMetrics.setAvailable(previousStatusKey === "connected");
      console.info("Worker machine metrics sampling enabled.");
    } catch (error) {
      console.warn(
        `Worker machine metrics unavailable (${error instanceof Error ? error.message : "failed to start"}); tasks and ACP continue.`,
      );
      machineMetrics = undefined;
    }
    // Local-AI detection and reporting are advisory: a host that cannot start (bad machine-local
    // configuration, a manager that fails to construct) must never take tasks or ACP down with it.
    try {
      const localAiConfig = await LocalAiConfig.open(options.stateDirectory);
      // The stored sudo credential lives in the same machine credential store as the identity
      // key (recorded mode, this request id, so elevation resolves identically); the manager's
      // Docker access reads it per invocation, so storing/clearing applies without a restart.
      const sudoCredentials = bindWorkerSudoCredentialStore(
        createWorkerCredentialStore(options.stateDirectory, { mode: state.credentialStoreMode }),
        state.requestId,
      );
      const manager = new LocalAiManager({
        stateDirectory: options.stateDirectory,
        customImages: localAiConfig.customImages,
        env: process.env,
        loadModelFacts: () => localAiConfig.modelFacts(),
        saveModelFacts: (facts) => localAiConfig.saveModelFacts(facts),
        runPrivileged: storedSudoRunner(() => sudoCredentials.load()),
        hardware: async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3_000);
          try {
            const [gpuResult, memoryResult] = await Promise.allSettled([
              gpuCollector(controller.signal),
              memoryCollector(),
            ]);
            const gpu = gpuResult.status === "fulfilled" ? gpuResult.value : undefined;
            const memory = memoryResult.status === "fulfilled" ? memoryResult.value : undefined;
            const vramBytes =
              gpu?.available === true
                ? gpu.devices.reduce((sum, device) => sum + (device.vramTotalBytes ?? 0), 0)
                : undefined;
            const freeRamBytes =
              memory?.available === true
                ? (memory.availableBytes ??
                  (memory.totalBytes !== undefined && memory.usedBytes !== undefined
                    ? Math.max(0, memory.totalBytes - memory.usedBytes)
                    : undefined))
                : undefined;
            const totalRamBytes = memory?.available === true ? memory.totalBytes : undefined;
            // Per-device figures behind the aggregate, so a load dialog can name and select the
            // machine's GPUs instead of only their summed VRAM.
            const boundedDevices = hardwareDevices(gpu);
            if (
              vramBytes === undefined &&
              freeRamBytes === undefined &&
              totalRamBytes === undefined &&
              (boundedDevices === undefined || boundedDevices.length === 0)
            ) {
              return null;
            }
            return {
              ...(vramBytes !== undefined && vramBytes > 0 ? { vramBytes } : {}),
              ...(freeRamBytes !== undefined ? { freeRamBytes } : {}),
              ...(totalRamBytes !== undefined ? { totalRamBytes } : {}),
              ...(boundedDevices !== undefined && boundedDevices.length > 0
                ? { devices: boundedDevices }
                : {}),
            };
          } finally {
            clearTimeout(timer);
          }
        },
      });
      localAi = new LocalAiHost(serverLocalAiTransport(client, control), trust, manager, {
        stateDirectory: options.stateDirectory,
        config: localAiConfig,
        sudoCredentials,
      });
      localAi.setAvailable(previousStatusKey === "connected");
      console.info("Worker local AI host enabled.");
    } catch (error) {
      console.warn(
        `Worker local AI host unavailable (${error instanceof Error ? error.message : "failed to start"}); tasks and ACP continue.`,
      );
      localAi = undefined;
    }
    await waitForShutdown(close);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

function formatControlStatus(status: WorkerControlStatus): string {
  if (status.status === "connected") return "Worker control connected.";
  if (status.reason === "connecting") return "Worker control connecting.";
  return `Worker control disconnected (${status.reason}). ${DISCONNECT_GUIDANCE[status.reason]}`;
}

/** Close the connection once on SIGINT/SIGTERM, detaching both handlers before awaiting it. */
function waitForShutdown(close: () => Promise<void>): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const stop = () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    void close().then(resolve, reject);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return promise;
}
