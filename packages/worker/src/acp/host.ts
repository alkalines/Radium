import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import {
  methods,
  RequestError,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
} from "@agentclientprotocol/sdk";
import type {
  PromptRequest,
  PromptResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import type { ForkSessionRequest, ForkSessionResponse } from "@agentclientprotocol/sdk/unstable";
import {
  ACP_AGENT_SESSIONS_MAX,
  ACP_AGENT_SESSIONS_SYNC_CHUNK,
  ACP_INTERACTION_REQUEST_BYTES,
  utf8Bytes,
  acpAgentDefinitionError,
  validAcpToken,
  type AcpAgentDefinitionWire,
  type AcpAgentSessionEntry,
  type AcpCommandPayload,
  type AcpConfig,
  type AcpAgentReport,
  type AcpBackend,
  type AcpInteractionAnswer,
  type AcpInteractionRequest,
  type AcpTurnReport,
  type AcpProfile,
  type AcpSessionStatus,
} from "contracts/acp/contract";
import { acpConfigValueFor, selectedAcpModel } from "contracts/acp/models";
import { expandGatewayEnv } from "contracts/acp/gateway";
import type { GatewayKey, GatewayKeyStore } from "../auth/gateway.js";
import { agentEnvironment, resolveAgentCommand, sandboxEnvironment } from "./config.js";
import { AcpAgentProcess, agentReport, probeAgent } from "./process.js";
import { probeProviders, redirectProviderToGateway } from "./providers.js";
import {
  SandboxError,
  sandboxErrorForExit,
  sandboxReasonMessage,
  type SandboxManager,
} from "../sandbox/manager.js";
import { AcpLifecycle, acpDelay } from "./lifecycle.js";
import { normalizeElicitation } from "./interactions.js";
import {
  AcpTimeline,
  normalizeConfig,
  normalizeToolContent,
  normalizeTurnUsage,
} from "./timeline.js";
import { AcpRelay } from "./relay.js";
import {
  AcpSigned,
  fixedErrorCode,
  workerErrorCode,
  type AcpLocalPatch,
  type AuthorizedCommand,
  type PatchContext,
  type VerifiedBinding,
} from "./signed.js";
import type { WorkerTrust } from "../e2ee/trust.js";
import { prepareTempDirectory } from "../presence.js";
import { validChatWorkerDirectory } from "contracts/worker/chat-tools";
import type {
  AcpTransport,
  AcpAnsweredInteraction,
  AcpAssignment,
  AcpClaim,
  AcpGatewayState,
  AcpSessionPatch,
  AcpWarmSession,
} from "./transport.js";

/** How long a refused warm chat is left alone before its binding and chat key are re-checked. */
const WARM_REFUSAL_MS = 3_000;

/**
 * What the host knows of a chat's agent session. `agentId`, `profile` and `cwd` are the
 * creator-signed values once verified; `config` is the session's latest advertised config.
 */
interface SessionBinding {
  agentId: string;
  profile: AcpProfile;
  backend: AcpBackend;
  cwd: string;
  sessionId: string | null;
  status: AcpSessionStatus;
  epoch: number;
  config: AcpConfig | null;
}

/** An agent session as the agent lists it; the title is sealed before anything is sent. */
interface IndexedSession {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt: number;
}

interface LocalSession {
  chat: string;
  binding: SessionBinding;
  timeline: AcpTimeline;
  relay: AcpRelay;
  /** Creator-signed binding of the chat; `cwd`/`agentId`/`profile` come from it. */
  verified?: VerifiedBinding;
  keyEpoch?: number;
  process?: AcpAgentProcess;
  /** Deterministic sandbox name for a sandbox-backend session (its process is per-session). */
  sandboxName?: string;
  /** Last activity of a sandbox session (idle process stop never removes its sandbox). */
  lastUsed?: number;
  setup?: Promise<LocalSession>;
  warming?: Promise<void>;
  running: boolean;
  preparing: boolean;
  updates: Promise<void>;
  /** Set by `session/new`: the agent's cumulative cost starts at zero in this process. */
  costFromZero?: boolean;
  gatewayFailure?: string;
  /**
   * Timeline rebuilt by the last `session/load`/`resume`. Reloading again replays the same
   * conversation into the same memory cap, so it cannot recover items evicted from it.
   */
  reopened?: AcpTimeline;
  /** Error the last failed warm open reported; an identical failure on retry is not re-sent. */
  warmError?: string;
}
interface AgentSlot {
  definition: AcpAgentDefinitionWire;
  profile: AcpProfile;
  process?: AcpAgentProcess;
  starting?: Promise<AcpAgentProcess>;
  stopping?: Promise<void>;
  failures: number;
  lastUsed: number;
  restartAt: number;
}
interface PendingInteraction {
  chat: string;
  /** The Worker's own copy of the request; a signed answer is validated against it. */
  request: AcpInteractionRequest;
  resolve(answer: AcpInteractionAnswer | null): void;
}

export interface AcpHostOptions {
  /** Gateway-profile agents: the Gateway origin (env templates append `/api/openai/v1`) and key. */
  gateway?: { url: string; keys: GatewayKeyStore };
  /** Docker Sandboxes backend for sandbox-backend sessions and agent reports. */
  sandbox?: SandboxManager;
}

function slotKey(agentId: string, profile: AcpProfile): string {
  return `${agentId}:${profile}`;
}

/** Fixed session-error text for a sandbox failure (never carries paths or free text). */
function sandboxFailureMessage(error: unknown): string | undefined {
  return error instanceof SandboxError ? sandboxReasonMessage(error.reason) : undefined;
}

/**
 * Hosts local agents while the server owns durable commands and user decisions. Every command,
 * answer, definition, binding and chat key is verified against the paired Worker's trust anchor,
 * and all content written to the server is sealed.
 */
export class AcpHost {
  private readonly lifecycle = new AcpLifecycle();
  private readonly slots = new Map<string, AgentSlot>();
  private readonly retired = new Set<AgentSlot>();
  private readonly sessions = new Map<string, LocalSession>();
  private readonly earlyUpdates = new WeakMap<AcpAgentProcess, SessionNotification[]>();
  private readonly interactions = new Map<string, PendingInteraction>();
  private readonly commandTails = new Map<string, Promise<void>>();
  private readonly claimed = new Set<string>();
  private readonly turns = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private readonly warm = new Map<string, AcpWarmSession>();
  private readonly unsubscribers: (() => void)[] = [];
  private readonly retry: ReturnType<typeof setInterval>;
  private readonly idle: ReturnType<typeof setInterval>;
  private reports: AcpAgentReport[] = [];
  private assignments: AcpAssignment[] = [];
  private available = false;
  private stopped = false;
  private recovered = false;
  private initialized = false;
  private pumping = false;
  private commandDirty = false;
  private initializing?: Promise<void>;
  private definitionsReady = false;
  private definitionsRevision = 0;
  private maintenance: Promise<void> = Promise.resolve();
  private gatewayState: AcpGatewayState = { access: "off", keyId: null };
  private gatewayKey: GatewayKey | null = null;
  private gatewayReconciliation?: Promise<void>;
  private gatewayDirty = false;
  private readonly signed: AcpSigned;
  /** Warm chats refused a moment ago (unverifiable binding or chat key), skipped until then. */
  private readonly warmCooldown = new Map<string, number>();
  /**
   * Enabled agents without a slot because of their authorization: `unauthorized` when verification
   * definitively failed, `pending` while trust or transport failures keep it from completing.
   */
  private unverifiedAgents = new Map<string, "unauthorized" | "pending">();
  /** The definition set whose verification hit a transient failure; re-verified on `retry`. */
  private definitionsRetry?: {
    revision: number;
    definitions: AcpAgentDefinitionWire[];
    pending: AcpAgentDefinitionWire[];
    checking: boolean;
  };
  /** Answered interactions being verified right now, by row ID. */
  private readonly answering = new Set<string>();
  /** Startup orphan sweep runs once, after the first warm-session list is known. */
  private sandboxSwept = false;

  /** @param trust The paired Worker's trust anchor everything served is verified against. */
  constructor(
    private readonly transport: AcpTransport,
    private readonly options: AcpHostOptions,
    trust: WorkerTrust,
  ) {
    this.signed = new AcpSigned(trust, transport);
    this.retry = setInterval(() => {
      void this.connect();
      void this.pump();
      void this.syncWarm();
      if (this.gatewayDirty) void this.reconcileGateway();
      void this.retryDefinitions();
    }, 1_000);
    this.idle = setInterval(() => {
      void this.stopIdleAgents();
    }, 60_000);
  }

  /** Control availability gates recovery, claims, subscriptions and durable delivery. */
  setAvailable(value: boolean): void {
    const reconnected = value && !this.available;
    this.available = value;
    this.lifecycle.setAvailable(value);
    if (value) {
      if (reconnected && this.initialized)
        void this.applyDefinitions(
          // Definitions still awaiting verification have no slot; keep them in the set.
          this.definitionsRetry?.definitions ??
            [...this.slots.values()]
              .filter((slot) => slot.profile === "native")
              .map((slot) => slot.definition),
        );
      void this.connect();
      void this.pump();
      void this.syncWarm();
    }
  }

  private async connect(): Promise<void> {
    if (!this.available || this.stopped || this.initialized || this.initializing) return;
    this.initializing = (async () => {
      // Commands claimed by a previous process fail before this one follows any state.
      if (!this.recovered) {
        await this.transport.recover();
        this.recovered = true;
      }
      if (this.stopped) return;
      if (this.options.gateway) {
        this.unsubscribers.push(
          this.transport.gatewayState((state) => {
            this.gatewayState = state;
            this.gatewayDirty = true;
            if (state.access === "off") {
              for (const local of this.sessions.values())
                if (local.binding.profile === "gateway")
                  local.gatewayFailure = "Gateway access turned off";
            }
            void this.reconcileGateway();
          }),
        );
      }
      this.unsubscribers.push(
        this.transport.definitions((definitions) => {
          void this.applyDefinitions(definitions);
        }),
        this.transport.commands((assignments) => {
          this.assignments = assignments;
          this.commandDirty = true;
          const pending = new Set(assignments.map((assignment) => assignment.id));
          for (const command of this.claimed)
            if (!pending.has(command)) this.claimed.delete(command);
          void this.pump();
        }),
        this.transport.warmSessions((sessions) => {
          this.warm.clear();
          for (const session of sessions) this.warm.set(session.chatId, session);
          for (const [chat, local] of this.sessions) if (!this.warm.has(chat)) local.relay.stop();
          if (!this.sandboxSwept) {
            this.sandboxSwept = true;
            void this.sweepSandboxOrphans();
          }
          void this.syncWarm();
        }),
        this.transport.answered((answers) => {
          for (const answer of answers) {
            const pending = this.interactions.get(answer.requestKey);
            if (pending) void this.acceptAnswer(pending, answer);
          }
        }),
      );
      this.initialized = true;
      void this.pump();
      void this.syncWarm();
    })()
      .catch(() => undefined)
      .finally(() => {
        this.initializing = undefined;
      });
    await this.initializing;
  }
  /** Deterministic ACP sandbox name for one session identity. */
  private acpSandboxName(input: {
    agentId: string;
    profile: AcpProfile;
    chat: string;
    cwd: string;
  }): string | undefined {
    const manager = this.options.sandbox;
    return manager?.sandboxName(
      "acp",
      `acp:${input.agentId}:${input.profile}:${input.chat}:${input.cwd}`,
    );
  }

  /** Startup sweep: remove Radium-owned sandboxes bound to no live (warm or local) session. */
  private async sweepSandboxOrphans(): Promise<void> {
    const manager = this.options.sandbox;
    if (!manager || this.stopped) return;
    const live = new Set<string>();
    for (const entry of this.warm.values()) {
      if (entry.backend !== "sandbox") continue;
      const name = this.acpSandboxName({
        agentId: entry.agentId,
        profile: entry.profile,
        chat: entry.chatId,
        cwd: entry.cwd,
      });
      if (name) live.add(name);
    }
    for (const local of this.sessions.values()) if (local.sandboxName) live.add(local.sandboxName);
    await manager.sweepOrphans(live).catch(() => undefined);
    // From here the manager's periodic sweep may retry owned leftovers: the live set is known.
    manager.markStartupSweepComplete();
  }

  private reconcileGateway(): Promise<void> {
    if (this.gatewayReconciliation) return this.gatewayReconciliation;
    const gateway = this.options.gateway;
    if (!gateway || this.stopped || !this.available) return Promise.resolve();
    this.gatewayReconciliation = (async () => {
      while (this.gatewayDirty && !this.stopped && this.available) {
        this.gatewayDirty = false;
        const state = this.gatewayState;
        if (state.access === "off") {
          this.gatewayKey = null;
          const slots = [...this.slots.values(), ...this.retired].filter(
            (slot) => slot.profile === "gateway",
          );
          await Promise.all([gateway.keys.delete(), ...slots.map((slot) => this.stopAgent(slot))]);
          continue;
        }
        this.gatewayKey ??= await gateway.keys.get();
        if (state !== this.gatewayState) {
          this.gatewayDirty = true;
          continue;
        }
        if (state.access === "active" && this.gatewayKey?.keyId === state.keyId) continue;
        for (const local of this.sessions.values())
          if (local.binding.profile === "gateway") local.gatewayFailure = "Gateway key deleted";
        await Promise.all(
          [...this.slots.values(), ...this.retired]
            .filter((slot) => slot.profile === "gateway")
            .map((slot) => this.stopAgent(slot)),
        );
        if (this.gatewayState !== state) {
          this.gatewayDirty = true;
          continue;
        }
        const minted = await this.transport.mintGatewayKey();
        const latest = this.gatewayState;
        if (this.stopped || latest.access === "off") {
          this.gatewayDirty = !this.stopped;
          continue;
        }
        if (latest.access === "active" && latest !== state && latest.keyId !== minted.keyId) {
          this.gatewayDirty = true;
          continue;
        }
        await gateway.keys.set(minted);
        this.gatewayKey = minted;
        if (this.gatewayState === latest)
          this.gatewayState = { access: "active", keyId: minted.keyId };
        this.gatewayDirty =
          this.gatewayState.access !== "active" || this.gatewayState.keyId !== minted.keyId;
      }
    })()
      .catch(() => {
        this.gatewayDirty = true;
      })
      .finally(() => {
        this.gatewayReconciliation = undefined;
      });
    return this.gatewayReconciliation;
  }

  private activeGatewayKey(): GatewayKey {
    const secret = this.gatewayKey;
    if (
      this.gatewayState.access !== "active" ||
      !secret ||
      secret.keyId !== this.gatewayState.keyId
    )
      throw new Error(
        this.gatewayState.access === "off" ? "Gateway access turned off" : "Gateway key deleted",
      );
    return secret;
  }

  /**
   * Verify one definition for a paired Worker. A trust or transport failure is `pending` (retried),
   * never a refusal; only a definitive verification failure is `unauthorized`.
   */
  private async checkDefinition(
    definition: AcpAgentDefinitionWire,
  ): Promise<"ok" | "unauthorized" | "pending"> {
    try {
      return (await this.signed.verifyDefinition(definition)) ? "ok" : "unauthorized";
    } catch {
      return "pending";
    }
  }

  /** Re-verify definitions a transient failure left pending; reapply once any of them resolves. */
  private async retryDefinitions(): Promise<void> {
    const retry = this.definitionsRetry;
    if (!retry || retry.checking || !this.available || this.stopped) return;
    retry.checking = true;
    try {
      const outcomes = await Promise.all(
        retry.pending.map((definition) => this.checkDefinition(definition)),
      );
      if (this.definitionsRetry !== retry || retry.revision !== this.definitionsRevision) return;
      // Reapplying re-probes every agent, so wait until verification can actually progress.
      if (outcomes.some((outcome) => outcome !== "pending"))
        await this.applyDefinitions(retry.definitions);
    } finally {
      retry.checking = false;
    }
  }

  private async applyDefinitions(definitions: AcpAgentDefinitionWire[]): Promise<void> {
    const revision = ++this.definitionsRevision;
    this.definitionsReady = false;
    this.definitionsRetry = undefined;
    const counts = new Map<string, number>();
    for (const definition of definitions)
      counts.set(definition.agentId, (counts.get(definition.agentId) ?? 0) + 1);
    // Definitions are executable code: authenticate before even probing the binary.
    const checks = await Promise.all(
      definitions.map((definition) =>
        counts.get(definition.agentId) === 1
          ? this.checkDefinition(definition)
          : ("unauthorized" as const),
      ),
    );
    if (revision !== this.definitionsRevision || this.stopped) return;
    const pending = definitions.filter((_, index) => checks[index] === "pending");
    if (pending.length) this.definitionsRetry = { revision, definitions, pending, checking: false };
    this.unverifiedAgents = new Map(
      definitions.flatMap((definition, index) => {
        const check = checks[index]!;
        return definition.enabled && check !== "ok" ? [[definition.agentId, check] as const] : [];
      }),
    );
    const previous = new Map(this.slots);
    this.slots.clear();
    for (const [index, definition] of definitions.entries()) {
      if (checks[index] !== "ok") continue;
      if (!definition.enabled) continue;
      for (const profile of ["native", "gateway"] as const) {
        // A Gateway slot exists for both forms; which one applies is decided at spawn from the
        // definition's env rows and the agent's advertised providers capability.
        if (profile === "gateway" && !definition.gateway?.enabled) continue;
        const key = slotKey(definition.agentId, profile);
        const existing = previous.get(key);
        if (existing && JSON.stringify(existing.definition) === JSON.stringify(definition)) {
          this.slots.set(key, existing);
          previous.delete(key);
        } else {
          this.slots.set(key, {
            definition,
            profile,
            failures: 0,
            lastUsed: Date.now(),
            restartAt: 0,
          });
        }
      }
    }
    for (const slot of previous.values()) this.retired.add(slot);
    void this.stopRetiredAgents();
    try {
      const reports = await Promise.all(
        [...this.slots.values()]
          .filter((slot) => slot.profile === "native")
          .map(async (slot) => {
            const report = await probeAgent(slot.definition, this.abort.signal, {
              sandboxManager: this.options.sandbox,
            });
            const defaults = this.reports.find(
              (entry) => entry.agentId === report.agentId,
            )?.defaults;
            return defaults ? { ...report, defaults } : report;
          }),
      );
      if (this.stopped || revision !== this.definitionsRevision) return;
      this.reports = reports;
      const defaults = await this.lifecycle.run("worker", () =>
        this.transport.reportAgents({ agents: reports }),
      );
      if (this.stopped || revision !== this.definitionsRevision) return;
      for (const report of reports)
        if (defaults[report.agentId]) report.defaults = defaults[report.agentId];
      this.definitionsReady = true;
      void this.pump();
      void this.syncWarm();
      this.maintenance = this.maintenance
        .catch(() => undefined)
        .then(async () => {
          for (const report of reports) {
            if (this.stopped || !this.available || revision !== this.definitionsRevision) return;
            if (report.status !== "ready" && report.sandbox?.available !== true) continue;
            const key = `agent:${report.agentId}`;
            const work = (this.commandTails.get(key) ?? Promise.resolve())
              .catch(() => undefined)
              .then(async () => {
                await this.discoverDefaults(report.agentId);
                if (report.capabilities.list || report.sandbox?.available)
                  await this.syncAgentSessions(report.agentId);
              })
              .catch(() => undefined);
            this.commandTails.set(key, work);
            await work;
            if (this.commandTails.get(key) === work) this.commandTails.delete(key);
          }
        });
    } catch {
      // The next notice, `sync` or poll delivers a fresh definition set.
    }
  }

  /**
   * One ephemeral probe sandbox process for a sandbox-declaring agent: create in a temp cwd,
   * initialize the in-sandbox command, hand the process to the caller, then stop and remove.
   * Used by discovery and session sync, which have no session of their own — never a host
   * fallback, so a missing `sbx` surfaces as the fixed sandbox reason instead.
   */
  private async ephemeralSandboxProcess(definition: AcpAgentDefinitionWire): Promise<{
    process: AcpAgentProcess;
    capability: AcpAgentReport["capabilities"];
    mountPath: string;
    cleanup: () => Promise<void>;
  }> {
    if (!definition.sandbox) throw new SandboxError("sandbox_binding_unavailable");
    const manager = this.options.sandbox;
    if (!manager) throw new SandboxError("sandbox_unavailable");
    if (acpAgentDefinitionError(definition)) throw new Error("Invalid agent definition");
    const mountPath = await mkdtemp(join(tmpdir(), "radium-sbx-probe-"));
    const name = manager.sandboxName("probe", `probe:${definition.agentId}:${crypto.randomUUID()}`);
    const cleanup = async () => {
      await manager.removeSandbox(name).catch(() => undefined);
      await rm(mountPath, { recursive: true, force: true }).catch(() => undefined);
    };
    try {
      const hosts = [...definition.sandbox.network];
      if (definition.sandbox.credentialBinding)
        hosts.push(definition.sandbox.credentialBinding.host);
      await manager.ensureSandbox({
        name,
        kit: definition.sandbox.kit,
        mountPath,
        networkHosts: hosts,
      });
      const env = sandboxEnvironment(definition);
      let process!: AcpAgentProcess;
      process = new AcpAgentProcess(
        definition,
        manager.binary() ?? "sbx",
        {
          update: (notification) => this.onUpdate(process, notification),
          permission: (request) => this.permission(process, request),
          elicitation: (request) => this.elicitation(process, request),
          elicitationComplete: () => undefined,
          exited: () => undefined,
        },
        env,
        () =>
          manager.execStdio({
            name,
            argv: [definition.sandbox!.command, ...definition.sandbox!.args],
            env,
          }),
        60_000,
      );
      let capability: AcpAgentReport["capabilities"];
      try {
        capability = agentReport(definition, await process.ready).capabilities;
      } catch (error) {
        const exitCode = process.child.exitCode;
        await cleanup().catch(() => undefined);
        if (exitCode === 127 || exitCode === 125) throw sandboxErrorForExit(exitCode);
        throw error;
      }
      return {
        process,
        capability,
        mountPath,
        cleanup: async () => {
          await process.stop().catch(() => undefined);
          await cleanup();
        },
      };
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
  }

  /** Discovery is optional and must never turn a successfully probed agent into a failed one. */
  private async discoverDefaults(agentId: string): Promise<void> {
    const report = this.reports.find((entry) => entry.agentId === agentId);
    const slot = this.slots.get(slotKey(agentId, "native"));
    const sandboxDefinition = slot?.definition.sandbox ? slot.definition : undefined;
    if (
      !report ||
      (report.status !== "ready" && report.sandbox?.available !== true) ||
      (!sandboxDefinition && !report.capabilities.delete) ||
      report.defaults?.config
    )
      return;
    let process: AcpAgentProcess | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    let sessionCwd: string | undefined;
    let sessionId: string | undefined;
    try {
      if (sandboxDefinition) {
        const ephemeral = await this.ephemeralSandboxProcess(sandboxDefinition);
        process = ephemeral.process;
        cleanup = ephemeral.cleanup;
        sessionCwd = ephemeral.mountPath;
        // Sandbox capabilities may be the only ones this agent has (host binary absent).
        if (!ephemeral.capability.delete) return;
      } else {
        process = await this.processFor(agentId);
      }
      const created = await process.connection.agent.request(methods.agent.session.new, {
        cwd: sessionCwd ?? (await prepareTempDirectory()),
        mcpServers: [],
      });
      sessionId = created.sessionId;
      // Notifications the agent sent before answering are dispatched asynchronously: let their
      // handlers record them before they are read.
      await nextMacrotask();
      const timeline = new AcpTimeline();
      for (const notification of this.earlyUpdates.get(process) ?? [])
        if (notification.sessionId === sessionId) timeline.update(notification.update);
      const defaults = {
        config: normalizeConfig(created),
        ...(timeline.sessionPatch.commands ? { commands: timeline.sessionPatch.commands } : {}),
      };
      this.reports = this.reports.map((entry) =>
        entry.agentId === agentId ? { ...entry, defaults } : entry,
      );
      await this.lifecycle.run("worker", () =>
        this.transport.reportAgents({ agents: this.reports }),
      );
    } catch {
      // Some agents cannot create a session before sign-in; discovery is best effort only.
    } finally {
      if (process && sessionId) {
        await process.connection.agent
          .request(methods.agent.session.delete, { sessionId })
          .catch(() => undefined);
        this.earlyUpdates.set(
          process,
          (this.earlyUpdates.get(process) ?? []).filter(
            (notification) => notification.sessionId !== sessionId,
          ),
        );
      }
      await cleanup?.().catch(() => undefined);
    }
  }

  /** Enumerate all directories once, diff locally, and send only changed metadata in chunks. */
  private async syncAgentSessions(agentId: string): Promise<void> {
    const write = (args: Omit<Parameters<AcpTransport["syncSessions"]>[0], "agentId">) =>
      this.lifecycle.run(`agent-index:${agentId}`, () =>
        this.transport.syncSessions({ agentId, ...args }),
      );
    await write({ upserts: [], removals: [], start: true });
    let cleanup: (() => Promise<void>) | undefined;
    try {
      // Fetched first: without a verified owner key a Worker publishes no index titles.
      const index = await this.signed.indexSealer();
      const known = new Map(
        (await this.transport.knownSessions({ agentId })).map((row) => [row.sessionId, row]),
      );
      // Sandbox-declaring agents sync through an ephemeral probe sandbox, never the host slot.
      const sandboxDefinition = this.slots.get(slotKey(agentId, "native"))?.definition.sandbox
        ? this.slots.get(slotKey(agentId, "native"))!.definition
        : undefined;
      let process: AcpAgentProcess;
      if (sandboxDefinition) {
        const ephemeral = await this.ephemeralSandboxProcess(sandboxDefinition);
        process = ephemeral.process;
        cleanup = ephemeral.cleanup;
        if (!ephemeral.capability.list) {
          await write({ upserts: [], removals: [], finish: { count: 0, truncated: false } });
          return;
        }
      } else {
        process = await this.processFor(agentId);
      }
      const sessions = new Map<string, IndexedSession>();
      let cursor: string | undefined;
      let truncated = false;
      for (let page = 0; page < 50; page++) {
        const response = await process.connection.agent.request(
          methods.agent.session.list,
          cursor ? { cursor } : {},
        );
        for (const session of response.sessions) {
          if (!validAcpToken(session.sessionId) || !validChatWorkerDirectory(session.cwd))
            throw new Error("Agent returned invalid session metadata");
          if (!sessions.has(session.sessionId) && sessions.size === ACP_AGENT_SESSIONS_MAX) {
            truncated = true;
            break;
          }
          const parsed = session.updatedAt ? Date.parse(session.updatedAt) : NaN;
          const previous = sessions.get(session.sessionId) ?? known.get(session.sessionId);
          const title = session.title?.trim().slice(0, 500);
          sessions.set(session.sessionId, {
            sessionId: session.sessionId,
            cwd: session.cwd,
            ...(title ? { title } : {}),
            updatedAt: Number.isFinite(parsed) ? parsed : (previous?.updatedAt ?? Date.now()),
          });
        }
        cursor = response.nextCursor ?? undefined;
        if (truncated || !cursor) break;
        if (sessions.size >= ACP_AGENT_SESSIONS_MAX || page === 49) {
          truncated = true;
          break;
        }
      }
      const upserts: AcpAgentSessionEntry[] = [];
      for (const { title, ...entry } of sessions.values()) {
        const previous = known.get(entry.sessionId);
        // Titles are sealed to the owner key; the keyed tag detects a change without opening
        // the stored box, and a different owner epoch forces a re-seal.
        const tag = title ? await index.tag(agentId, entry.sessionId, title) : undefined;
        const current =
          previous &&
          previous.cwd === entry.cwd &&
          previous.updatedAt === entry.updatedAt &&
          previous.titleTag === tag &&
          (tag === undefined || previous.sealedTitle?.epoch === index.epoch);
        if (current) continue;
        if (!title) {
          upserts.push(entry);
          continue;
        }
        const sealed = await index.seal(agentId, entry.sessionId, title);
        upserts.push({
          ...entry,
          sealedTitle: { epoch: sealed.epoch, box: sealed.box },
          titleTag: sealed.tag,
        });
      }
      const removals = truncated ? [] : [...known.keys()].filter((id) => !sessions.has(id));
      for (
        let offset = 0;
        offset < Math.max(upserts.length, removals.length);
        offset += ACP_AGENT_SESSIONS_SYNC_CHUNK
      )
        await write({
          upserts: upserts.slice(offset, offset + ACP_AGENT_SESSIONS_SYNC_CHUNK),
          removals: removals.slice(offset, offset + ACP_AGENT_SESSIONS_SYNC_CHUNK),
        });
      await write({ upserts: [], removals: [], finish: { count: sessions.size, truncated } });
    } catch (error) {
      await write({ upserts: [], removals: [], finish: { error: "ACP_FAILED" } });
      throw error;
    } finally {
      await cleanup?.().catch(() => undefined);
    }
  }

  private async stopRetiredAgents(): Promise<void> {
    for (const slot of this.retired) {
      if (
        slot.starting ||
        [...this.sessions.values()].some(
          (local) =>
            (local.process === slot.process && local.running) ||
            (local.binding.agentId === slot.definition.agentId &&
              local.binding.profile === slot.profile &&
              (local.setup || local.preparing)),
        )
      )
        continue;
      await this.stopAgent(slot);
      this.retired.delete(slot);
    }
  }

  private async pump(): Promise<void> {
    if (
      !this.initialized ||
      !this.definitionsReady ||
      !this.available ||
      this.stopped ||
      this.pumping
    )
      return;
    this.pumping = true;
    this.commandDirty = false;
    try {
      for (const assignment of this.assignments) {
        if (!this.available || this.stopped) return;
        if (this.claimed.has(assignment.id)) continue;
        let claim: AcpClaim | null;
        try {
          claim = await this.transport.claim({ commandId: assignment.id });
        } catch {
          return;
        }
        if (!claim) continue;
        this.claimed.add(claim.commandId);
        let command: AuthorizedCommand;
        try {
          command = await this.signed.verifyCommand(claim);
        } catch (error) {
          // A refused command does nothing but report a fixed code; no content is touched.
          void this.finish(claim, "failed", workerErrorCode(error)).catch(() => undefined);
          continue;
        }
        const payload = command.payload;
        const key = claim.chatId ?? ("agentId" in payload ? `agent:${payload.agentId}` : "worker");
        const work = (this.commandTails.get(key) ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => this.execute(claim, command))
          .catch(() => undefined);
        this.commandTails.set(key, work);
        void work.finally(() => {
          if (this.commandTails.get(key) === work) this.commandTails.delete(key);
        });
      }
    } finally {
      this.pumping = false;
      if (this.commandDirty) void this.pump();
    }
  }

  /**
   * The session binding a command runs against: `agentId`, `profile` and `cwd` are the
   * creator-signed values and `sessionId` is the proven one. Pre-session choices arrive as signed
   * `set_config`/`set_mode` commands, so the server's view carries nothing else to apply.
   */
  private sessionBinding(
    session: NonNullable<AcpClaim["session"]>,
    verified: VerifiedBinding,
    sessionId: string | null,
  ): SessionBinding {
    return {
      agentId: verified.agentId,
      profile: verified.profile,
      backend: verified.backend,
      cwd: verified.cwd,
      sessionId,
      status: session.status,
      epoch: session.epoch,
      config: null,
    };
  }

  private relayFor(chat: string, timeline: AcpTimeline): AcpRelay {
    // The sealer reads the chat's current verified binding whenever an epoch opens.
    const sealer = this.signed.frameSealer(() => this.sessions.get(chat)?.verified);
    return new AcpRelay(this.transport, chat, timeline, sealer);
  }

  private local(
    chat: string,
    binding: SessionBinding,
    verified: VerifiedBinding,
    keyEpoch: number,
  ): LocalSession {
    let local = this.sessions.get(chat);
    if (!local) {
      const timeline = new AcpTimeline();
      local = {
        chat,
        binding: { ...binding },
        timeline,
        relay: this.relayFor(chat, timeline),
        running: false,
        preparing: false,
        updates: Promise.resolve(),
      };
      this.sessions.set(chat, local);
    } else {
      // A scope change or rotation invalidates the current frame capsule.
      if (
        local.verified &&
        (verified.version !== local.verified.version || keyEpoch !== local.keyEpoch)
      )
        local.relay.stop();
      local.binding.epoch = Math.max(local.binding.epoch, binding.epoch);
      local.binding.backend = binding.backend;
      if (!local.binding.sessionId) local.binding.sessionId = binding.sessionId;
    }
    local.verified = verified;
    local.keyEpoch = keyEpoch;
    return local;
  }

  private patch(local: LocalSession, patch: AcpLocalPatch): Promise<unknown> {
    if (patch.sessionId) local.binding.sessionId = patch.sessionId;
    if (patch.config) {
      local.binding.config = patch.config;
      local.timeline.sessionPatch.config = patch.config;
    }
    if (patch.status) local.binding.status = patch.status;
    if (patch.commands) local.timeline.sessionPatch.commands = patch.commands;
    if (patch.usage) local.timeline.sessionPatch.usage = patch.usage;
    // Any other error write replaces what viewers see, so the next warm failure is new to them.
    if (patch.error !== undefined) local.warmError = undefined;
    return this.writePatch(local.chat, patch, {
      binding: local.verified,
      agentId: local.binding.agentId,
      sessionId: local.binding.sessionId,
    });
  }

  /**
   * Queue a lifecycle patch behind the chat's earlier writes. Free text is sealed and new session
   * IDs are signed inside the queued operation, once, so a retry resends the same bytes without
   * reordering patches.
   */
  private writePatch(chat: string, patch: AcpLocalPatch, context: PatchContext): Promise<unknown> {
    let wire: Promise<AcpSessionPatch> | undefined;
    return this.lifecycle.run(chat, async () => {
      wire ??= this.signed.patchForWire(chat, patch, context);
      const sealed = await wire;
      if (Object.keys(sealed).length === 0) return undefined;
      return this.transport.updateSession({ chatId: chat, patch: sealed });
    });
  }

  private async processFor(
    agentId: string,
    profile: AcpProfile = "native",
  ): Promise<AcpAgentProcess> {
    const key = slotKey(agentId, profile);
    const slot = this.slots.get(key);
    if (!slot) throw this.missingAgent(agentId, profile);
    if (profile === "gateway") {
      await this.reconcileGateway();
      this.activeGatewayKey();
    }
    slot.lastUsed = Date.now();
    if (slot.starting) return slot.starting;
    if (slot.process) return slot.process;
    slot.starting = (async () => {
      if (slot.restartAt > Date.now())
        await acpDelay(slot.restartAt - Date.now(), this.abort.signal);
      if (this.stopped) throw new Error("ACP host stopped");
      const invalid = acpAgentDefinitionError(slot.definition);
      if (invalid) throw new Error(invalid);
      let environment: NodeJS.ProcessEnv | undefined;
      let gatewayKey: GatewayKey | undefined;
      let gatewayOrigin: string | undefined;
      let redirect = false;
      if (profile === "gateway") {
        const gateway = this.options.gateway;
        if (!gateway || !slot.definition.gateway?.enabled)
          throw new Error("This agent does not offer a Gateway profile.");
        gatewayOrigin = gateway.url.replace(/\/+$/, "");
        gatewayKey = this.activeGatewayKey();
        const models = await this.transport.gatewayModels();
        if (!models.length) throw new Error("The workspace has no Gateway models.");
        if (this.activeGatewayKey() !== gatewayKey) throw new Error("Gateway key deleted");
        if (slot.definition.gateway.env.length) {
          environment = agentEnvironment(
            slot.definition,
            expandGatewayEnv(slot.definition.gateway.env, {
              url: `${gatewayOrigin}/api/openai/v1`,
              key: gatewayKey.key,
              models,
            }),
          );
        } else {
          // Redirect form: no Gateway secret in the child environment; the key is configured
          // over the ACP connection after initialize, before any session exists.
          redirect = true;
        }
      }
      const command = await resolveAgentCommand(slot.definition.command);
      if (!command)
        throw new Error(`${slot.definition.command} was not found on this Worker's PATH`);
      if (this.stopped) throw new Error("ACP host stopped");
      if (gatewayKey && this.activeGatewayKey() !== gatewayKey)
        throw new Error("Gateway key deleted");
      const process = new AcpAgentProcess(
        slot.definition,
        command,
        {
          update: (notification) => this.onUpdate(process, notification),
          permission: (request) => this.permission(process, request),
          elicitation: (request) => this.elicitation(process, request),
          elicitationComplete: () => undefined,
          exited: () => this.processExited(slot, process),
        },
        environment,
      );
      // Shutdown must own the child even before initialize has answered.
      slot.process = process;
      try {
        const response = await process.ready;
        if (this.stopped) throw new Error("ACP host stopped");
        if (gatewayKey && this.activeGatewayKey() !== gatewayKey)
          throw new Error("Gateway key deleted");
        if (redirect) {
          if (!process.providersAdvertised)
            throw new Error("This agent does not offer a Gateway profile.");
          if (!gatewayOrigin || !gatewayKey)
            throw new Error("This agent does not offer a Gateway profile.");
          await redirectProviderToGateway(process.connection, {
            origin: gatewayOrigin,
            key: gatewayKey.key,
          });
          if (this.activeGatewayKey() !== gatewayKey) throw new Error("Gateway key deleted");
        }
        if (profile === "native" && this.slots.get(key) === slot) {
          const previous = this.reports.find((entry) => entry.agentId === agentId);
          const providers = process.providersAdvertised
            ? await probeProviders(process.connection)
            : [];
          const report = agentReport(slot.definition, response, previous?.sandbox, providers);
          if (previous?.defaults) report.defaults = previous.defaults;
          this.reports = [...this.reports.filter((entry) => entry.agentId !== agentId), report];
        }
        return process;
      } catch (error) {
        if (slot.process === process) slot.process = undefined;
        await process.stop();
        throw error;
      }
    })().finally(() => {
      slot.starting = undefined;
    });
    return slot.starting;
  }

  /** Why an agent has no slot; the text reaches the Session as its (sealed) error. */
  private missingAgent(agentId: string, profile: AcpProfile): Error {
    const unverified = this.unverifiedAgents.get(agentId);
    if (unverified === "pending")
      return new Error(
        "This Worker cannot verify the agent's authorization right now (workspace roster or connection unavailable); it retries automatically.",
      );
    if (unverified === "unauthorized")
      return new Error(
        "This agent is not authorized for paired Workers. The workspace owner must review and save it in Agents.",
      );
    if (profile === "gateway") return new Error("This agent does not offer a Gateway profile.");
    return new Error("Agent removed");
  }

  private processExited(slot: AgentSlot, process: AcpAgentProcess): void {
    if (slot.process === process) slot.process = undefined;
    slot.failures += 1;
    slot.restartAt = Date.now() + Math.min(60_000, 1_000 * 2 ** (slot.failures - 1));
    for (const local of this.sessions.values()) {
      if (local.process !== process) continue;
      local.process = undefined;
      this.cancelInteractions(local.chat);
      // Pending prompt requests reject through the SDK and own their terminal lifecycle.
      if (!local.running) local.binding.status = "idle";
    }
  }

  private onUpdate(process: AcpAgentProcess, notification: SessionNotification): Promise<void> {
    const local = [...this.sessions.values()].find(
      (candidate) =>
        candidate.process === process && candidate.binding.sessionId === notification.sessionId,
    );
    if (!local) {
      // Agents can announce commands/config for a new session before new returns its ID.
      const pending = this.earlyUpdates.get(process) ?? [];
      if (
        pending.length < 64 &&
        utf8Bytes(JSON.stringify(pending)) + utf8Bytes(JSON.stringify(notification)) <= 1024 * 1024
      ) {
        pending.push(notification);
        this.earlyUpdates.set(process, pending);
      }
      return Promise.resolve();
    }
    local.updates = local.updates
      .catch(() => undefined)
      .then(async () => {
        const ops = local.timeline.update(notification.update);
        local.relay.push(ops);
        for (const op of ops) {
          if (op.op !== "session.patch") continue;
          const patch: AcpLocalPatch = {};
          if (op.config) patch.config = op.config;
          if (op.commands) patch.commands = op.commands;
          if (op.info?.title) patch.title = op.info.title;
          if (Object.keys(patch).length) await this.patch(local, patch);
        }
      });
    return local.updates;
  }

  /**
   * The per-session sandbox process for a sandbox-backend session: lazily creates the session
   * sandbox (session directory mounted at its real path, definition network policy) and spawns
   * `sbx exec -i` with definition env only. An env-template Gateway sandbox session requires a
   * declared credential binding and fails with the fixed binding reason otherwise; a
   * redirect-form Gateway sandbox session (no Gateway env rows) needs no binding — the
   * provider is configured over the in-sandbox stdio connection, the key never entering the
   * sandbox environment or launch arguments. A definition without a sandbox block is refused
   * the binding way in both forms.
   */
  private async sandboxProcessFor(local: LocalSession, slot: AgentSlot): Promise<AcpAgentProcess> {
    if (local.process) return local.process;
    const definition = slot.definition;
    const sandbox = definition.sandbox;
    if (!sandbox) throw new SandboxError("sandbox_binding_unavailable");
    const manager = this.options.sandbox;
    if (!manager) throw new SandboxError("sandbox_unavailable");
    const invalid = acpAgentDefinitionError(definition);
    if (invalid) throw new Error(invalid);
    const hosts = [...sandbox.network];
    const gatewayProfile = local.binding.profile === "gateway";
    const gatewayEnvForm = (definition.gateway?.env.length ?? 0) > 0;
    if (gatewayProfile) {
      if (!definition.gateway?.enabled)
        throw new Error("This agent does not offer a Gateway profile.");
      if (gatewayEnvForm && !sandbox.credentialBinding)
        throw new SandboxError("sandbox_binding_unavailable");
      if (sandbox.credentialBinding) hosts.push(sandbox.credentialBinding.host);
      const gatewayUrl = this.options.gateway?.url;
      if (gatewayUrl) {
        try {
          hosts.push(new URL(gatewayUrl).hostname);
        } catch {
          // An unparseable configured origin adds no network rule.
        }
      }
    }
    const name = this.acpSandboxName({
      agentId: definition.agentId,
      profile: local.binding.profile,
      chat: local.chat,
      cwd: local.binding.cwd,
    })!;
    local.sandboxName = name;
    await manager.ensureSandbox({
      name,
      kit: sandbox.kit,
      mountPath: local.binding.cwd,
      networkHosts: hosts,
    });
    const env = sandboxEnvironment(definition);
    let process!: AcpAgentProcess;
    process = new AcpAgentProcess(
      definition,
      manager.binary() ?? "sbx",
      {
        update: (notification) => this.onUpdate(process, notification),
        permission: (request) => this.permission(process, request),
        elicitation: (request) => this.elicitation(process, request),
        elicitationComplete: () => undefined,
        exited: () => this.sandboxProcessExited(local, process),
      },
      env,
      () =>
        manager.execStdio({
          name,
          argv: [sandbox.command, ...sandbox.args],
          env,
        }),
      60_000,
    );
    local.process = process;
    local.lastUsed = Date.now();
    try {
      await process.ready;
      if (gatewayProfile && !gatewayEnvForm) {
        const origin = this.options.gateway?.url.replace(/\/+$/, "");
        if (!origin || !process.providersAdvertised)
          throw new Error("This agent does not offer a Gateway profile.");
        await this.reconcileGateway();
        const key = this.activeGatewayKey();
        const models = await this.transport.gatewayModels();
        if (!models.length) throw new Error("The workspace has no Gateway models.");
        if (this.activeGatewayKey() !== key) throw new Error("Gateway key deleted");
        await redirectProviderToGateway(process.connection, { origin, key: key.key });
      }
      return process;
    } catch (error) {
      if (local.process === process) local.process = undefined;
      const exitCode = process.child.exitCode;
      await process.stop().catch(() => undefined);
      if (error instanceof SandboxError) throw error;
      if (exitCode === 127 || exitCode === 125) throw sandboxErrorForExit(exitCode);
      throw error;
    }
  }

  private sandboxProcessExited(local: LocalSession, process: AcpAgentProcess): void {
    if (local.process === process) local.process = undefined;
    this.cancelInteractions(local.chat);
    if (!local.running) local.binding.status = "idle";
  }

  /**
   * Open (or reopen) the agent session. A memory-capped timeline is reloaded only when
   * `reloadEvicted` asks for it (history requests), never under a running turn.
   */
  private async ensureSession(local: LocalSession, reloadEvicted = false): Promise<LocalSession> {
    const slot = this.slots.get(slotKey(local.binding.agentId, local.binding.profile));
    if (!slot) throw this.missingAgent(local.binding.agentId, local.binding.profile);
    const sandboxBackend = local.binding.backend === "sandbox";
    if (local.binding.profile === "gateway" && !sandboxBackend) {
      await this.reconcileGateway();
      this.activeGatewayKey();
    }
    if (local.setup) return local.setup;
    // A running turn owns its process, timeline and relay; its prompt request settles the turn.
    if (local.running) {
      if (!local.process) throw new Error("Agent process exited");
      return local;
    }
    if (!sandboxBackend && local.process && local.process === slot.process) {
      if (!(reloadEvicted && local.timeline.needsReload && local.reopened !== local.timeline))
        return local;
    }
    if (
      sandboxBackend &&
      local.process &&
      !(reloadEvicted && local.timeline.needsReload && local.reopened !== local.timeline)
    )
      return local;
    local.setup = (async () => {
      const process = sandboxBackend
        ? await this.sandboxProcessFor(local, slot)
        : await this.processFor(local.binding.agentId, local.binding.profile);
      const report = sandboxBackend
        ? agentReport(
            slot.definition,
            await process.ready,
            this.reports.find((entry) => entry.agentId === local.binding.agentId)?.sandbox,
          )
        : local.binding.profile === "native"
          ? this.reports.find((entry) => entry.agentId === local.binding.agentId)!
          : agentReport(slot.definition, await process.ready);
      const previousId = local.binding.sessionId;
      local.process = process;
      try {
        let response;
        let history: "full" | "resumed" | "none" = "none";
        if (previousId) {
          local.timeline = new AcpTimeline();
          local.relay.stop();
          local.relay = this.relayFor(local.chat, local.timeline);
          // A reopened session's cumulative cost is known only if the agent reports it again.
          local.costFromZero = false;
          if (report.capabilities.loadSession) {
            response = await process.connection.agent.request(methods.agent.session.load, {
              sessionId: previousId,
              cwd: local.binding.cwd,
              mcpServers: [],
            });
            history = "full";
          } else if (report.capabilities.resume) {
            response = await process.connection.agent.request(methods.agent.session.resume, {
              sessionId: previousId,
              cwd: local.binding.cwd,
              mcpServers: [],
            });
            history = "resumed";
            local.timeline.update({
              sessionUpdate: "notice",
              title: "Earlier history is not available from this agent",
              severity: "info",
            });
          } else {
            await this.patch(local, { status: "ended" });
            throw new Error("This agent cannot reopen the session");
          }
        } else {
          const created = await process.connection.agent.request(methods.agent.session.new, {
            cwd: local.binding.cwd,
            mcpServers: [],
          });
          local.binding.sessionId = created.sessionId;
          local.costFromZero = true;
          response = created;
          const pending = this.earlyUpdates.get(process) ?? [];
          this.earlyUpdates.set(
            process,
            pending.filter((notification) => notification.sessionId !== created.sessionId),
          );
          for (const notification of pending)
            if (notification.sessionId === created.sessionId)
              void this.onUpdate(process, notification);
        }
        await local.updates;
        if (previousId) local.reopened = local.timeline;
        const config = normalizeConfig(response, local.binding.config ?? undefined);
        await this.patch(local, { sessionId: local.binding.sessionId!, config, history });
        local.relay.push([{ op: "session.patch", config }]);
        // Last known config: every new session updates it; a reopened one fills it only when the
        // agent has none yet (imported sessions of an agent that never had `session/new` here).
        if (local.binding.profile === "native" && (!previousId || !report.defaults?.config)) {
          report.defaults = {
            config: local.binding.config ?? config,
            commands: local.timeline.sessionPatch.commands ?? [],
          };
          if (sandboxBackend) {
            const entry = this.reports.find((candidate) => candidate.agentId === report.agentId);
            if (entry) entry.defaults = report.defaults;
          }
          await this.lifecycle.run("worker", () =>
            this.transport.reportAgents({ agents: this.reports }),
          );
        }
        local.lastUsed = Date.now();
        return local;
      } catch (error) {
        // A sandbox process that survived a failed open stays owned by this session (no slot
        // owns it); only an exited connection drops the reference.
        if (!sandboxBackend || !local.process || local.process.connection.signal.aborted)
          local.process = undefined;
        if (
          local.binding.profile === "native" &&
          error instanceof RequestError &&
          error.code === -32000
        ) {
          report.status = "needs_auth";
          await this.lifecycle.run("worker", () =>
            this.transport.reportAgents({ agents: this.reports }),
          );
          throw new Error(`Sign in to ${report.name}`);
        }
        throw error;
      }
    })().finally(() => {
      local.setup = undefined;
    });
    return local.setup;
  }

  private async syncWarm(): Promise<void> {
    if (!this.initialized || !this.definitionsReady || !this.available || this.stopped) return;
    await Promise.all(
      [...this.warm.values()].map(async (entry) => {
        const chat = entry.chatId;
        if (entry.e2ee.rekey) {
          const local = this.sessions.get(chat);
          if (local) {
            local.relay.stop();
            local.verified = undefined;
          }
          return;
        }
        if ((this.warmCooldown.get(chat) ?? 0) > Date.now()) return;
        let verified: VerifiedBinding;
        try {
          // Only chats whose creator-signed binding verifies are opened or streamed.
          const session = await this.signed.verifySession({
            chat,
            e2ee: entry.e2ee,
            agentId: entry.agentId,
            profile: entry.profile,
            backend: entry.backend,
            cwd: entry.cwd,
            sessionId: entry.sessionId,
          });
          verified = session.binding;
        } catch {
          this.warmCooldown.set(chat, Date.now() + WARM_REFUSAL_MS);
          const refused = this.sessions.get(chat);
          if (refused) {
            refused.relay.stop();
            refused.verified = undefined;
          }
          return;
        }
        const local = this.local(
          chat,
          {
            agentId: entry.agentId,
            profile: entry.profile,
            backend: entry.backend,
            cwd: entry.cwd,
            sessionId: entry.sessionId,
            status: entry.status,
            epoch: entry.epoch,
            config: null,
          },
          verified,
          entry.e2ee.keyEpoch,
        );
        if (local.relay.active || local.warming || local.binding.status === "ended") return;
        local.warming = (async () => {
          try {
            if (entry.sessionId) await this.ensureSession(local);
            if (!this.warm.has(chat) || this.stopped) return;
            await local.relay.start(Math.max(entry.epoch, local.binding.epoch));
            local.binding.epoch = local.relay.epoch;
            local.warmError = undefined;
          } catch (error) {
            // Retrying a failed open (no verifiable chat key yet, agent unavailable) every second
            // would only repeat the same failure.
            this.warmCooldown.set(chat, Date.now() + WARM_REFUSAL_MS);
            // Viewers wait for a snapshot that never comes unless the failure is reported. An
            // agent that no longer knows the session (-32002) cannot reopen it: the Session ends.
            const message = error instanceof Error ? error.message.slice(0, 400) : String(error);
            const gone = error instanceof RequestError && error.code === -32002;
            const report = gone
              ? `The agent no longer has this session: ${message}`
              : `Could not open the session: ${message}`;
            // Each report is a server write (sealed anew); viewers already show an identical one.
            if (report === local.warmError) return;
            await this.patch(local, gone ? { status: "ended", error: report } : { error: report })
              .then(() => {
                local.warmError = report;
              })
              .catch(() => {});
          }
        })().finally(() => {
          local.warming = undefined;
        });
        await local.warming;
      }),
    );
  }

  private async execute(claim: AcpClaim, command: AuthorizedCommand): Promise<void> {
    const payload = command.payload;
    const local =
      claim.chatId && claim.session && command.binding
        ? this.local(
            claim.chatId,
            this.sessionBinding(claim.session, command.binding, command.sessionId),
            command.binding,
            claim.session.e2ee.keyEpoch,
          )
        : undefined;
    try {
      if (this.stopped) throw new Error("Worker stopped before execution");
      if (!this.available) throw new Error("Worker disconnected before execution");
      if (payload.kind === "prompt") {
        if (!local) throw new Error("Session deleted");
        local.preparing = true;
        local.gatewayFailure = undefined;
        await this.ensureSession(local);
        if (local.warming) await local.warming;
        if (this.warm.has(local.chat) && !local.relay.active) {
          await local.relay.start(Math.max(local.binding.epoch, local.relay.epoch));
          local.binding.epoch = local.relay.epoch;
        }
        await this.patch(local, { status: "running", error: null });
        local.running = true;
        local.relay.push([
          ...local.timeline.startTurn(claim.commandId),
          ...local.timeline.user(payload.prompt),
        ]);
        const turn = this.prompt(local, claim, payload);
        this.turns.add(turn);
        void turn.finally(() => this.turns.delete(turn)).catch(() => undefined);
        return;
      }
      if (payload.kind === "cancel") {
        if (local?.process && local.binding.sessionId) {
          await local.process.connection.agent.notify(methods.agent.session.cancel, {
            sessionId: local.binding.sessionId,
          });
        }
        if (local) this.cancelInteractions(local.chat);
      } else if (payload.kind === "set_config") {
        if (!local) throw new Error("Session deleted");
        await this.ensureSession(local);
        // Drafted Gateway choices arrive as bare Gateway slugs; the live Gateway session's
        // choice values may be provider-prefixed, so map the slug onto the agent's value.
        // Native sessions keep exact-value application.
        const value =
          local.binding.profile === "gateway"
            ? acpConfigValueFor(local.binding.config, payload.configId, payload.value)
            : payload.value;
        const request: SetSessionConfigOptionRequest = {
          sessionId: local.binding.sessionId!,
          configId: payload.configId,
          ...(typeof value === "boolean" ? { type: "boolean", value } : { value }),
        };
        const response = await local.process!.connection.agent.request<
          SetSessionConfigOptionResponse,
          SetSessionConfigOptionRequest
        >(methods.agent.session.setConfigOption, request);
        const config = normalizeConfig(response, local.binding.config ?? undefined);
        await this.patch(local, { config });
        local.relay.push([{ op: "session.patch", config }]);
      } else if (payload.kind === "set_mode") {
        if (!local) throw new Error("Session deleted");
        await this.ensureSession(local);
        await this.setMode(local, payload.modeId);
      } else if (payload.kind === "history") {
        if (local && payload.epoch === local.relay.epoch) {
          await this.ensureSession(local, true);
          if (local.warming) await local.warming;
          // A reload replaced the relay: reopen the warm stream with a fresh snapshot epoch; the
          // client requests history again against that epoch.
          if (this.warm.has(local.chat) && !local.relay.active) {
            await local.relay.start(Math.max(local.binding.epoch, payload.epoch));
            local.binding.epoch = local.relay.epoch;
          }
          // One request streams consecutive older pages up to its item limit; each page drains
          // before the next, so the relay's outage buffer never overflows and drops them.
          let before = payload.before;
          let remaining = payload.limit;
          while (remaining > 0 && payload.epoch === local.relay.epoch && local.relay.active) {
            const page = local.timeline.history(before, remaining);
            local.relay.push(page, "history");
            await local.relay.flush();
            const window = page[0];
            const count = page.length - 1;
            if (window?.op !== "window" || !window.hasMore || count === 0) break;
            remaining -= count;
            before = window.start;
          }
        }
      } else if (payload.kind === "sync_sessions") {
        await this.syncAgentSessions(payload.agentId);
      } else if (payload.kind === "authenticate" || payload.kind === "logout") {
        const process = await this.processFor(payload.agentId);
        if (payload.kind === "authenticate")
          await process.connection.agent.request(methods.agent.authenticate, {
            methodId: payload.methodId,
          });
        else await process.connection.agent.request(methods.agent.logout, {});
        const response = await process.connection.agent.request(methods.agent.initialize, {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {}, url: {} },
          },
          clientInfo: { name: "radium-worker", version: "0.1.0" },
        });
        const report = agentReport(
          this.slots.get(slotKey(payload.agentId, "native"))!.definition,
          response,
          this.reports.find((entry) => entry.agentId === payload.agentId)?.sandbox,
        );
        this.reports = this.reports.map((entry) =>
          entry.agentId === payload.agentId
            ? { ...report, ...(entry.defaults ? { defaults: entry.defaults } : {}) }
            : entry,
        );
        await this.lifecycle.run("worker", () =>
          this.transport.reportAgents({ agents: this.reports }),
        );
      } else if (payload.kind === "fork") {
        if (
          !local ||
          !this.reports.find((entry) => entry.agentId === local.binding.agentId)?.capabilities.fork
        )
          throw new Error("Agent does not support fork");
        await this.ensureSession(local);
        const request: ForkSessionRequest = {
          sessionId: local.binding.sessionId!,
          cwd: local.binding.cwd,
          mcpServers: [],
        };
        const response = await local.process!.connection.agent.request<
          ForkSessionResponse,
          ForkSessionRequest
        >("session/fork", request);
        await this.writePatch(
          payload.targetChat,
          { sessionId: response.sessionId, status: "idle" },
          { binding: undefined, agentId: local.binding.agentId, sessionId: response.sessionId },
        );
      } else if (payload.kind === "close" || payload.kind === "delete") {
        const profile = payload.profile;
        const backend: AcpBackend =
          payload.backend ?? command.binding?.backend ?? claim.target?.backend ?? "host";
        const sessions = [...this.sessions].filter(
          ([, session]) =>
            session.binding.agentId === payload.agentId &&
            session.binding.profile === profile &&
            session.binding.sessionId === payload.sessionId,
        );
        try {
          // A running turn is cancelled before its session is closed and dropped locally.
          for (const [chat, session] of sessions) {
            if (session.running && session.process)
              await session.process.connection.agent
                .notify(methods.agent.session.cancel, { sessionId: payload.sessionId })
                .catch(() => undefined);
            this.cancelInteractions(chat);
          }
          let capability = this.reports.find((entry) => entry.agentId === payload.agentId)
            ?.capabilities[payload.kind];
          if (backend === "sandbox") {
            // The session's own process (never a shared host slot) receives the close; with no
            // live process there is nothing to ask, and the sandbox is removed below regardless.
            const own = sessions.map(([, session]) => session.process).find(Boolean);
            if (own) {
              if (!capability) {
                const slot = this.slots.get(slotKey(payload.agentId, profile));
                if (slot)
                  capability = agentReport(slot.definition, await own.ready.catch(() => undefined))[
                    "capabilities"
                  ][payload.kind];
              }
              if (capability) {
                await own.connection.agent.request(
                  payload.kind === "close"
                    ? methods.agent.session.close
                    : methods.agent.session.delete,
                  { sessionId: payload.sessionId },
                );
              }
            }
          } else if (capability) {
            const process = await this.processFor(payload.agentId, profile);
            await process.connection.agent.request(
              payload.kind === "close" ? methods.agent.session.close : methods.agent.session.delete,
              { sessionId: payload.sessionId },
            );
          }
          if (profile === "native" && capability && payload.kind === "delete")
            await this.lifecycle.run(`agent-index:${payload.agentId}`, () =>
              this.transport.syncSessions({
                agentId: payload.agentId,
                upserts: [],
                removals: [payload.sessionId],
              }),
            );
        } finally {
          for (const [chat, session] of sessions) {
            session.relay.stop();
            if (this.sessions.get(chat) === session) this.sessions.delete(chat);
          }
          if (backend === "sandbox" && this.options.sandbox) {
            // Terminal close/delete removes the session sandbox (best-effort, never blocking
            // teardown): stop its per-session process first, then `sbx rm --force`.
            const manager = this.options.sandbox;
            const names = new Set<string>();
            for (const [chat, session] of sessions) {
              if (session.sandboxName) names.add(session.sandboxName);
              else {
                const computed = this.acpSandboxName({
                  agentId: payload.agentId,
                  profile,
                  chat,
                  cwd: payload.cwd,
                });
                if (computed) names.add(computed);
              }
              const own = session.process;
              session.process = undefined;
              if (own) await own.stop().catch(() => undefined);
            }
            if (names.size === 0 && claim.target) {
              const computed = this.acpSandboxName({
                agentId: payload.agentId,
                profile,
                chat: claim.target.chat,
                cwd: payload.cwd,
              });
              if (computed) names.add(computed);
            }
            for (const name of names) await manager.removeSandbox(name).catch(() => undefined);
          }
        }
      }
      await this.finish(claim, "done");
    } catch (error) {
      const sandboxMessage = sandboxFailureMessage(error);
      const message =
        local?.gatewayFailure ??
        sandboxMessage ??
        (error instanceof Error ? error.message.slice(0, 500) : "Agent command failed");
      if (local && payload.kind === "prompt" && local.binding.status !== "ended")
        await this.patch(local, { status: "failed", error: message });
      await this.finish(claim, "failed", sandboxMessage ? "ACP_SANDBOX_UNAVAILABLE" : message);
    } finally {
      if (local && payload.kind === "prompt") local.preparing = false;
      await this.stopRetiredAgents();
    }
  }

  private async prompt(
    local: LocalSession,
    claim: AcpClaim,
    command: Extract<AcpCommandPayload, { kind: "prompt" }>,
  ): Promise<void> {
    // Usage facts are captured here so the server never asks the agent again: the model the turn
    // starts with, and the cumulative cost baseline (zero for a session created in this process).
    const startedAt = Date.now();
    const model = selectedAcpModel(local.binding.config);
    // Freeze the starting model onto this turn's items; later config changes must not relabel it.
    local.timeline.setTurnModel(model);
    const costBefore = local.timeline.sessionPatch.usage?.cost;
    const costFromZero = local.costFromZero === true && !costBefore;
    try {
      const response = await local.process!.connection.agent.request<PromptResponse, PromptRequest>(
        methods.agent.session.prompt,
        { sessionId: local.binding.sessionId!, prompt: command.prompt },
      );
      if (local.gatewayFailure) throw new Error(local.gatewayFailure);
      await local.updates;
      this.cancelInteractions(local.chat);
      local.relay.push(local.timeline.endTurn(response.stopReason));
      // `usage` is an unstable PromptResponse field that the stable SDK type does not declare.
      const turnUsage = normalizeTurnUsage((response as { usage?: unknown }).usage);

      // `usage_update.cost` is cumulative for the session: the turn's share is the difference,
      // and only when both ends are known in one currency and the counter did not reset.
      const costAfter = local.timeline.sessionPatch.usage?.cost;
      let turnCost: AcpTurnReport["cost"];
      if (costAfter && (costFromZero || costBefore?.currency === costAfter.currency)) {
        const before = costBefore?.amount ?? 0;
        if (costAfter.amount >= before)
          turnCost = { amount: costAfter.amount - before, currency: costAfter.currency };
      }

      await this.patch(local, {
        status:
          response.stopReason === "end_turn" || response.stopReason === "cancelled"
            ? "idle"
            : "failed",
        stopReason: response.stopReason,
        ...(local.timeline.sessionPatch.usage ? { usage: local.timeline.sessionPatch.usage } : {}),
        ...(turnUsage ? { turnUsage } : {}),
        turn: {
          command: claim.commandId,
          startedAt,
          ...(model ? { model } : {}),
          ...(turnCost ? { cost: turnCost } : {}),
        },
      });
      await this.finish(claim, "done");
    } catch (error) {
      let message =
        local.gatewayFailure ??
        (!local.process || local.process.connection.signal.aborted
          ? "Agent process exited"
          : error instanceof Error
            ? error.message.slice(0, 500)
            : "Agent prompt failed");
      if (
        !local.gatewayFailure &&
        local.binding.profile === "native" &&
        error instanceof RequestError &&
        error.code === -32000
      ) {
        const report = this.reports.find((entry) => entry.agentId === local.binding.agentId)!;
        report.status = "needs_auth";
        message = `Sign in to ${report.name}`;
        await this.lifecycle.run("worker", () =>
          this.transport.reportAgents({ agents: this.reports }),
        );
      }
      await local.updates.catch(() => undefined);
      this.cancelInteractions(local.chat);
      local.relay.push(local.timeline.endTurn(undefined, message));
      await this.patch(local, { status: "failed", error: message });
      await this.finish(
        claim,
        "failed",
        sandboxFailureMessage(error) ? "ACP_SANDBOX_UNAVAILABLE" : message,
      );
    } finally {
      local.running = false;
      local.lastUsed = Date.now();
      const slot = this.slots.get(slotKey(local.binding.agentId, local.binding.profile));
      if (slot) {
        slot.lastUsed = Date.now();
        if (local.process) slot.failures = 0;
      }
      await this.stopRetiredAgents();
    }
  }

  private async setMode(local: LocalSession, modeId: string): Promise<void> {
    await local.process!.connection.agent.request(methods.agent.session.setMode, {
      sessionId: local.binding.sessionId!,
      modeId,
    });
    await local.updates;
    const previous = local.binding.config;
    if (previous?.modes) {
      const config = { ...previous, modes: { ...previous.modes, currentModeId: modeId } };
      await this.patch(local, { config });
      local.relay.push([{ op: "session.patch", config }]);
    }
  }

  /**
   * Report a command's outcome. Only a fixed `ACP_WORKER_ERROR_CODES` value is sent, never free
   * text: it could leak content to the untrusted server.
   */
  private finish(claim: AcpClaim, status: "done" | "failed", error?: string): Promise<unknown> {
    return this.lifecycle.run(claim.chatId ?? "worker", () =>
      this.transport.finish({
        commandId: claim.commandId,
        status,
        ...(status === "failed" ? { error: fixedErrorCode(error) } : {}),
      }),
    );
  }

  private sessionFor(process: AcpAgentProcess, sessionId: string): LocalSession | undefined {
    return [...this.sessions.values()].find(
      (session) =>
        session.process === process && session.binding.sessionId === sessionId && session.running,
    );
  }

  /**
   * Accept a signed answer for a pending request, or reopen the interaction so the user can
   * answer again. An answer that is unsigned, from outside the audience, undecryptable or invalid
   * for the Worker's own copy of the request never reaches the agent.
   */
  private async acceptAnswer(
    pending: PendingInteraction,
    row: AcpAnsweredInteraction,
  ): Promise<void> {
    if (this.answering.has(row.id)) return;
    this.answering.add(row.id);
    try {
      const binding = this.sessions.get(pending.chat)?.verified;
      const decision = binding
        ? await this.signed.openAnswer(binding, row, pending.request).catch(() => null)
        : null;
      if (decision) pending.resolve(decision);
      else
        await this.lifecycle
          .run(pending.chat, () => this.transport.reopenInteraction({ interactionId: row.id }))
          .catch(() => undefined);
    } finally {
      this.answering.delete(row.id);
    }
  }

  private async ask(
    local: LocalSession,
    request: AcpInteractionRequest,
  ): Promise<AcpInteractionAnswer | null> {
    if (utf8Bytes(JSON.stringify(request)) > ACP_INTERACTION_REQUEST_BYTES) return null;
    const requestKey = crypto.randomUUID();
    const answer = Promise.withResolvers<AcpInteractionAnswer | null>();
    this.interactions.set(requestKey, { chat: local.chat, request, resolve: answer.resolve });
    try {
      // Sealed once, before queueing, so a retried open carries identical bytes; no verified
      // chat key means the request is cancelled rather than sent in the clear.
      if (!local.verified) return null;
      const sealed = await this.signed
        .sealRequest(local.verified, requestKey, request)
        .catch(() => undefined);
      if (!sealed) return null;
      const opened = this.lifecycle.run(local.chat, () =>
        this.transport.openInteraction({ chatId: local.chat, requestKey, sealed }),
      );
      void opened.catch(() => answer.resolve(null));
      const decision = await answer.promise;
      // Cancellation must reach the agent even if durable delivery is currently offline.
      // The queued open retains its idempotency key; resolution follows it when delivered.
      void opened
        .then(({ interactionId }) =>
          this.lifecycle.run(local.chat, () =>
            this.transport.resolveInteraction({
              interactionId,
              status: decision ? "resolved" : "cancelled",
            }),
          ),
        )
        .catch(() => undefined);
      return decision;
    } finally {
      this.interactions.delete(requestKey);
    }
  }

  private async permission(
    process: AcpAgentProcess,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const local = this.sessionFor(process, request.sessionId);
    if (!local) return { outcome: { outcome: "cancelled" } };
    const tool = request.toolCall;
    const normalized: AcpInteractionRequest = {
      kind: "permission",
      toolCallId: tool.toolCallId,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.kind ? { toolKind: tool.kind } : {}),
      ...(tool.locations
        ? {
            locations: tool.locations.map((location) => ({
              path: location.path,
              ...(location.line != null ? { line: location.line } : {}),
            })),
          }
        : {}),
      options: request.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
    };
    // Permission previews retain only text, diffs and references, never binary payloads.
    if (tool.content) {
      const content = normalizeToolContent(tool.content);
      while (
        content.length &&
        utf8Bytes(JSON.stringify({ ...normalized, content: JSON.stringify(content) })) >
          ACP_INTERACTION_REQUEST_BYTES
      )
        content.pop();
      normalized.content = JSON.stringify(content);
    }
    const answer = await this.ask(local, normalized);
    if (answer?.kind === "permission")
      return { outcome: { outcome: "selected", optionId: answer.optionId } };
    return { outcome: { outcome: "cancelled" } };
  }

  private async elicitation(
    process: AcpAgentProcess,
    request: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    if (!("sessionId" in request) || typeof request.sessionId !== "string")
      return { action: "cancel" };
    const local = this.sessionFor(process, request.sessionId);
    if (!local) return { action: "cancel" };
    const normalized = normalizeElicitation(request);
    if (!normalized) return { action: "decline" };
    const answer = await this.ask(local, normalized);
    if (answer?.kind !== "elicitation") return { action: "cancel" };
    return answer.action === "accept"
      ? {
          action: "accept",
          content: Object.fromEntries(answer.content.map((entry) => [entry.name, entry.value])),
        }
      : { action: answer.action };
  }

  private cancelInteractions(chat: string): void {
    for (const pending of this.interactions.values())
      if (pending.chat === chat) pending.resolve(null);
  }

  private async stopIdleAgents(): Promise<void> {
    for (const slot of this.slots.values()) {
      if (!slot.process || slot.starting || Date.now() - slot.lastUsed < 15 * 60_000) continue;
      const sessions = [...this.sessions.values()].filter(
        (local) => local.process === slot.process,
      );
      // Same guard as retired agents: a session mid-setup or preparing a prompt is about to use
      // this agent even before it is bound to the process.
      if (
        sessions.some((local) => local.running) ||
        [...this.sessions.values()].some(
          (local) =>
            local.binding.agentId === slot.definition.agentId &&
            local.binding.profile === slot.profile &&
            (local.setup || local.preparing),
        )
      )
        continue;
      await this.stopAgent(slot);
      for (const local of sessions)
        if (!this.warm.has(local.chat)) {
          local.relay.stop();
          this.sessions.delete(local.chat);
        }
    }
    // Sandbox-backend sessions own per-session processes with no slot: idle stop ends the
    // process only — the sandbox belongs to the session and survives warm restarts.
    for (const local of this.sessions.values()) {
      if (local.binding.backend !== "sandbox" || !local.process) continue;
      if (local.running || local.setup || local.preparing) continue;
      if (Date.now() - (local.lastUsed ?? 0) < 15 * 60_000) continue;
      const process = local.process;
      local.process = undefined;
      this.cancelInteractions(local.chat);
      await process.stop().catch(() => undefined);
    }
  }

  private stopAgent(slot: AgentSlot): Promise<void> {
    if (slot.stopping) return slot.stopping;
    const process = slot.process;
    if (!process) return Promise.resolve();
    slot.process = undefined;
    slot.stopping = (async () => {
      const closes = [...this.sessions.values()]
        .filter((local) => local.process === process)
        .map(async (local) => {
          local.process = undefined;
          this.cancelInteractions(local.chat);
          if (
            this.reports.find((entry) => entry.agentId === slot.definition.agentId)?.capabilities
              .close &&
            local.binding.sessionId
          ) {
            await process.connection.agent
              .request(methods.agent.session.close, { sessionId: local.binding.sessionId })
              .catch(() => undefined);
          }
        });
      const deadline = Promise.withResolvers<void>();
      const timer = setTimeout(deadline.resolve, 1_000);
      await Promise.race([Promise.allSettled(closes), deadline.promise]);
      clearTimeout(timer);
      await process.stop();
    })().finally(() => {
      slot.stopping = undefined;
    });
    return slot.stopping;
  }

  /** Stop claims, cancel agent requests, close sessions/processes and bound receipt flushing. */
  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.retry);
    clearInterval(this.idle);
    this.abort.abort();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    for (const pending of this.interactions.values()) pending.resolve(null);
    await this.gatewayReconciliation;
    const slots = [...this.slots.values(), ...this.retired];
    await Promise.all(slots.map((slot) => this.stopAgent(slot)));
    await Promise.all(
      slots.map(async (slot) => {
        await slot.starting?.catch(() => undefined);
        if (slot.process) await this.stopAgent(slot);
      }),
    );
    // Per-session sandbox processes stop with the host; their sandboxes are left for the next
    // startup's orphan sweep (live warm sessions rebind the same deterministic names).
    await Promise.allSettled(
      [...this.sessions.values()].map(async (local) => {
        const process = local.process;
        local.process = undefined;
        await process?.stop();
      }),
    );
    for (const local of this.sessions.values()) local.relay.stop();
    await this.lifecycle.close();
    await Promise.allSettled([...this.commandTails.values(), ...this.turns, this.maintenance]);
  }
}
