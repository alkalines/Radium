import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { realpath, rm, mkdtemp } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type InitializeResponse,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
} from "@agentclientprotocol/sdk";
import {
  acpAgentDefinitionError,
  type AcpAgentDefinition,
  type AcpAgentReport,
  type AcpProviderReport,
} from "contracts/acp/contract";
import { agentEnvironment, resolveAgentCommand, sandboxEnvironment } from "./config.js";
import { probeProviders, providersAdvertised } from "./providers.js";
import { SandboxError, sandboxErrorForExit, type SandboxManager } from "../sandbox/manager.js";
import type { AcpProfile } from "contracts/acp/contract";

/** Local protocol callbacks; raw requests never cross the server boundary. */
export interface AcpProcessHandlers {
  update(notification: SessionNotification): void | Promise<void>;
  permission(request: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  elicitation(request: CreateElicitationRequest): Promise<CreateElicitationResponse>;
  elicitationComplete?(notification: unknown): void | Promise<void>;
  /** The connection is gone (child exit or protocol close); the child may still be exiting. */
  exited(): void;
}

/** Own one stdio SDK connection and a bounded local-only stderr diagnostic ring. */
export class AcpAgentProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly connection: ClientConnection;
  readonly ready: Promise<InitializeResponse>;
  /** Whether `initialize` advertised `agentCapabilities.providers`; readable once `ready` resolves. */
  providersAdvertised = false;
  private stderr = Buffer.alloc(0);
  private stopping = false;
  private childEnded = false;
  private readonly exited = Promise.withResolvers<void>();
  private terminating?: Promise<void>;

  constructor(
    definition: AcpAgentDefinition,
    command: string,
    handlers: AcpProcessHandlers,
    environment: NodeJS.ProcessEnv = agentEnvironment(definition),
    /**
     * Launcher seam: supplies the already-spawned child instead of the host
     * `spawn(command, definition.args)` path. The sandbox backend passes an
     * `sbx exec -i` child from the sandbox manager; the ACP connection above the
     * transport is identical for both backends.
     */
    spawnChild?: () => ChildProcessWithoutNullStreams,
    /** Cold starts inside a sandbox (VM boot + agent boot) legitimately exceed the host budget. */
    initializeTimeoutMs = 15_000,
  ) {
    this.child = spawnChild
      ? spawnChild()
      : spawn(command, definition.args, {
          env: environment,
          stdio: ["pipe", "pipe", "pipe"],
        });
    const app = client({ name: "radium-worker" })
      .onRequest(methods.client.session.requestPermission, ({ params }) =>
        handlers.permission(params),
      )
      .onRequest(methods.client.elicitation.create, ({ params }) => handlers.elicitation(params))
      .onNotification(methods.client.session.update, ({ params }) => handlers.update(params))
      .onNotification(methods.client.elicitation.complete, ({ params }) =>
        handlers.elicitationComplete?.(params),
      );
    this.connection = app.connect(
      ndJsonStream(
        Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
        // Node and Bun declare incompatible BYOB overloads for the same Web Streams runtime.
        Readable.toWeb(this.child.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
    );
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = Buffer.concat([this.stderr, chunk]);
      if (this.stderr.length > 64 * 1024)
        this.stderr = Buffer.from(this.stderr.subarray(-64 * 1024));
    });
    const failed = Promise.withResolvers<never>();
    let disconnected = false;
    const disconnect = (error: Error) => {
      if (disconnected) return;
      disconnected = true;
      failed.reject(error);
      if (!this.stopping) handlers.exited();
    };
    const onExit = (error?: Error) => {
      if (this.childEnded) return;
      this.childEnded = true;
      this.exited.resolve();
      this.connection.close(new Error("Agent process exited"));
      disconnect(error ?? new Error("Agent process exited"));
    };
    this.child.once("error", onExit);
    this.child.once("exit", () => onExit());
    // A closed or failed connection makes the child unusable: terminate it, but `stop()` still
    // waits for the real child exit (with SIGKILL escalation).
    void this.connection.closed
      .catch(() => undefined)
      .then(() => {
        disconnect(new Error("Agent connection closed"));
        void this.terminate();
      });
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error("Agent initialization timed out")),
      initializeTimeoutMs,
    );
    this.ready = Promise.race([
      this.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {}, url: {} },
        },
        clientInfo: { name: "radium-worker", version: "0.1.0" },
      }),
      failed.promise,
      timeout.promise,
    ])
      .then((response) => {
        if (response.protocolVersion !== PROTOCOL_VERSION)
          throw new Error("Unsupported ACP protocol version");
        this.providersAdvertised = providersAdvertised(response);
        return response;
      })
      .finally(() => clearTimeout(timer));
  }

  /** Read diagnostics locally; callers must never relay this text to the server or chat output. */
  diagnostics(): string {
    return this.stderr.toString("utf8");
  }

  /** Terminate once, escalating to SIGKILL after five seconds. Sessions are closed by the host. */
  stop(): Promise<void> {
    this.stopping = true;
    this.connection.close();
    return this.terminate();
  }

  private terminate(): Promise<void> {
    this.terminating ??= (async () => {
      if (
        this.childEnded ||
        this.child.exitCode !== null ||
        this.child.signalCode !== null ||
        !this.child.pid
      )
        return;
      this.child.kill("SIGTERM");
      const timer = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
      await this.exited.promise;
      clearTimeout(timer);
    })();
    return this.terminating;
  }
}

/** Normalize advertised capabilities into the shared catalog, absent capabilities are false. */
export function agentReport(
  definition: AcpAgentDefinition,
  response?: InitializeResponse,
  sandbox?: AcpAgentReport["sandbox"],
  providers?: AcpProviderReport[],
): AcpAgentReport {
  const capabilities = response?.agentCapabilities;
  const session = capabilities?.sessionCapabilities;
  return {
    agentId: definition.agentId,
    name: definition.name,
    version: response?.agentInfo?.version ?? definition.version ?? "unknown",
    source: definition.source,
    ...(definition.icon ? { icon: definition.icon } : {}),
    status: "ready",
    capabilities: {
      loadSession: capabilities?.loadSession ?? false,
      list: Boolean(session?.list),
      resume: Boolean(session?.resume),
      close: Boolean(session?.close),
      delete: Boolean(session?.delete),
      fork: Boolean(session && "fork" in session && session.fork),
      logout: Boolean(capabilities?.auth?.logout),
      image: capabilities?.promptCapabilities?.image ?? false,
      audio: capabilities?.promptCapabilities?.audio ?? false,
      embeddedContext: capabilities?.promptCapabilities?.embeddedContext ?? false,
      mcpHttp: capabilities?.mcpCapabilities?.http ?? false,
      mcpSse: capabilities?.mcpCapabilities?.sse ?? false,
    },
    authMethods: (response?.authMethods ?? []).map((method) => ({
      id: method.id,
      name: method.name,
      type: "type" in method && method.type === "terminal" ? "terminal" : "agent",
      ...(method.description ? { description: method.description } : {}),
    })),
    ...(providers?.length ? { providers } : {}),
    ...(sandbox ? { sandbox } : {}),
  };
}

/** Options for {@link probeAgent}: the shared sandbox manager, and the profile being probed. */
export interface ProbeAgentOptions {
  sandboxManager?: SandboxManager;
  profile?: AcpProfile;
}

/**
 * Sandbox availability for one report, probed against an ephemeral sandbox (created in a temp
 * cwd, initialized, removed). Always present when the definition declares a sandbox block; a
 * Gateway profile without a declared credential binding reports the fixed binding reason and
 * never places the Gateway key anywhere. Host probing is never substituted for this path.
 */
export async function probeSandboxAvailability(
  definition: AcpAgentDefinition,
  options: ProbeAgentOptions = {},
  signal?: AbortSignal,
): Promise<NonNullable<AcpAgentReport["sandbox"]> | undefined> {
  const sandbox = definition.sandbox;
  if (!sandbox) return undefined;
  if (options.profile === "gateway" && definition.gateway?.enabled && !sandbox.credentialBinding) {
    return { available: false, reason: "sandbox_binding_unavailable" };
  }
  const manager = options.sandboxManager;
  if (!manager) return { available: false, reason: "sandbox_unavailable" };
  const probe = await manager.probe().catch(() => undefined);
  if (!probe?.available) {
    return { available: false, reason: probe?.reason ?? "sandbox_unavailable" };
  }
  if (signal?.aborted || acpAgentDefinitionError(definition)) {
    return { available: true };
  }
  const mountPath = await realpath(await mkdtemp(join(tmpdir(), "radium-sbx-probe-"))).catch(
    async () => mkdtemp(join(tmpdir(), "radium-sbx-probe-")),
  );
  const name = manager.sandboxName("probe", `probe:${definition.agentId}:${randomUUID()}`);
  let process: AcpAgentProcess | undefined;
  try {
    await manager.ensureSandbox({
      name,
      kit: sandbox.kit,
      mountPath,
      networkHosts: sandbox.network,
    });
    const abort = () => {
      void process?.stop();
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      process = new AcpAgentProcess(
        definition,
        manager.binary() ?? "sbx",
        {
          update: () => undefined,
          exited: () => undefined,
          permission: async () => ({ outcome: { outcome: "cancelled" } }),
          elicitation: async () => ({ action: "cancel" }),
        },
        sandboxEnvironment(definition),
        () =>
          manager.execStdio({
            name,
            argv: [sandbox.command, ...sandbox.args],
            env: sandboxEnvironment(definition),
          }),
      );
      if (signal?.aborted) abort();
      await process.ready;
      return { available: true };
    } catch (error) {
      if (error instanceof SandboxError) return { available: false, reason: error.reason };
      const exitCode = process?.child.exitCode;
      if (exitCode === 127 || exitCode === 125) {
        return { available: false, reason: sandboxErrorForExit(exitCode).reason };
      }
      return { available: false, reason: "sandbox_command_missing" };
    } finally {
      signal?.removeEventListener("abort", abort);
      await process?.stop().catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof SandboxError) return { available: false, reason: error.reason };
    return { available: false, reason: "sandbox_create_failed" };
  } finally {
    await manager.removeSandbox(name).catch(() => undefined);
    await rm(mountPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Probe locally without leaving a long-lived agent running or contacting the server. A failed probe
 * reports only its status: free-text reasons can carry local paths and are never sent.
 */
export async function probeAgent(
  definition: AcpAgentDefinition,
  signal?: AbortSignal,
  options: ProbeAgentOptions = {},
): Promise<AcpAgentReport> {
  const report = agentReport(definition);
  // Sandbox availability is independent of the host probe (either backend may work while the
  // other does not) and is reported whenever the definition declares a sandbox block.
  const sandbox = definition.sandbox
    ? await probeSandboxAvailability(definition, options, signal).catch(() => ({
        available: false as const,
        reason: "sandbox_unavailable" as const,
      }))
    : undefined;
  const withSandbox = (next: AcpAgentReport): AcpAgentReport =>
    sandbox ? { ...next, sandbox } : next;
  if (acpAgentDefinitionError(definition)) return withSandbox({ ...report, status: "failed" });
  const command = await resolveAgentCommand(definition.command);
  if (!command) return withSandbox({ ...report, status: "unavailable" });
  if (signal?.aborted) return withSandbox({ ...report, status: "failed" });
  const process = new AcpAgentProcess(definition, command, {
    update: () => undefined,
    exited: () => undefined,
    permission: async () => ({ outcome: { outcome: "cancelled" } }),
    elicitation: async () => ({ action: "cancel" }),
  });
  const abort = () => {
    void process.stop();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const response = await process.ready;
    // Probing may list providers but never sets one: no Gateway key is sent here.
    const providers = process.providersAdvertised ? await probeProviders(process.connection) : [];
    return withSandbox(agentReport(definition, response, undefined, providers));
  } catch {
    return withSandbox({ ...report, status: "failed" });
  } finally {
    signal?.removeEventListener("abort", abort);
    await process.stop();
  }
}
