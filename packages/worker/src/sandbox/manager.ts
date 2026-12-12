import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";
import { forbiddenAgentEnv } from "contracts/acp/contract";
import type { SandboxReason, WorkerSandboxCapability } from "contracts/worker/presence";
import type { WorkerSandboxErrorCode } from "contracts/worker/tasks";

/** Minimum `sbx` release whose `exec -e` env passing this Worker may rely on. */
export const SANDBOX_MIN_VERSION = "0.39.0" as const;
/** Built-in kit the native harness uses when the Worker configures none. */
export const SANDBOX_DEFAULT_KIT = "shell" as const;
/** Env var selecting the native-harness sandbox kit (`RADIUM_WORKER_SANDBOX_KIT`). */
export const WORKER_SANDBOX_KIT_ENV = "RADIUM_WORKER_SANDBOX_KIT";
/** Env var selecting native sandbox network allowlist hosts (comma-separated). */
export const WORKER_SANDBOX_NETWORK_ENV = "RADIUM_WORKER_SANDBOX_NETWORK";
/** Native sandboxes idle longer than this are swept on executor activity/close. */
export const SANDBOX_NATIVE_IDLE_MS = 10 * 60_000;
/**
 * Guest workspace path inside sandbox templates. sbx always mounts the primary workspace at its
 * host path (a target is rejected), so the manager links this path to the mount when it is an
 * empty directory: kits and tools that expect the conventional workspace location find the
 * project there, while signed host paths keep working through the mount itself.
 */
export const SANDBOX_GUEST_WORKSPACE = "/home/agent/workspace" as const;
/** First `sbx create` pulls the kit image and boots a microVM; allow generously, then re-check. */
export const SANDBOX_CREATE_TIMEOUT_MS = 180_000;
/** How often the Worker's background cron sweeps idle native sandboxes and stale orphans. */
export const SANDBOX_IDLE_SWEEP_INTERVAL_MS = 60_000;

const PROBE_TTL_MS = 60_000;
const DEFAULT_CAPTURE_BYTES = 1024 * 1024;

export type SandboxKind = "acp" | "native" | "probe";

/** Fixed sandbox failure of a Worker-local operation; never carries paths or free text. */
export class SandboxError extends Error {
  readonly reason: SandboxReason;
  readonly code: WorkerSandboxErrorCode;
  readonly exitCode?: number | null;

  constructor(
    reason: SandboxReason,
    options?: { exitCode?: number | null; code?: WorkerSandboxErrorCode },
  ) {
    super(sandboxReasonMessage(reason));
    this.name = "SandboxError";
    this.reason = reason;
    this.code = options?.code ?? sandboxReasonCode(reason);
    this.exitCode = options?.exitCode;
  }
}

/** The fixed, content-free text for one sandbox reason (safe to seal into a session error). */
export function sandboxReasonMessage(reason: SandboxReason): string {
  switch (reason) {
    case "sandbox_unavailable":
      return "Docker Sandboxes (sbx) is not available on this Worker.";
    case "sandbox_too_old":
      return "Docker Sandboxes (sbx) on this Worker is too old; version 0.39.0 or newer is required.";
    case "sandbox_create_failed":
      return "The Worker could not create the Docker Sandbox for this session.";
    case "sandbox_command_missing":
      return "The command is not available inside the Docker Sandbox.";
    case "sandbox_binding_unavailable":
      return "Sandbox execution is not available for this profile until a credential binding is declared.";
    case "sandbox_kit_unconfigured":
      return "No sandbox kit is configured on this Worker.";
  }
}

export function sandboxReasonCode(reason: SandboxReason): WorkerSandboxErrorCode {
  switch (reason) {
    case "sandbox_create_failed":
      return "SANDBOX_CREATE_FAILED";
    case "sandbox_command_missing":
      return "SANDBOX_COMMAND_MISSING";
    case "sandbox_kit_unconfigured":
      return "SANDBOX_KIT_UNCONFIGURED";
    default:
      return "SANDBOX_UNAVAILABLE";
  }
}

/** Map a failed `sbx` exit onto its fixed reason: 125 = sandbox missing, 127 = command missing. */
export function sandboxReasonForExit(
  exitCode: number | null | undefined,
  fallback: SandboxReason = "sandbox_create_failed",
): SandboxReason {
  if (exitCode === 125) return "sandbox_create_failed";
  if (exitCode === 127) return "sandbox_command_missing";
  return fallback;
}

export function sandboxErrorForExit(
  exitCode: number | null | undefined,
  fallback: SandboxReason = "sandbox_create_failed",
): SandboxError {
  return new SandboxError(sandboxReasonForExit(exitCode, fallback), { exitCode });
}

/** Parse `sbx version v0.x.y …` output into dotted semver parts, or `null` when absent. */
export function parseSandboxVersion(
  text: string,
): { version: string; parts: [number, number, number] } | null {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  const parts: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return { version: parts.join("."), parts };
}

function versionAtLeast(
  parts: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (parts[index]! > minimum[index]!) return true;
    if (parts[index]! < minimum[index]!) return false;
  }
  return true;
}

/** Worker-configured native sandbox settings: kit (default built-in `shell`) and network hosts. */
export interface SandboxWorkerConfig {
  /** Empty string means the operator explicitly configured no kit: native sandbox calls fail fixed. */
  kit: string;
  networkHosts: string[];
}

/**
 * Resolve native sandbox configuration from `RADIUM_WORKER_SANDBOX_KIT` /
 * `RADIUM_WORKER_SANDBOX_NETWORK`. An explicitly empty kit stays empty (unconfigured); an unset
 * kit defaults to the built-in `shell`.
 */
export function resolveSandboxConfig(
  env: Record<string, string | undefined> = process.env,
): SandboxWorkerConfig {
  const rawKit = env[WORKER_SANDBOX_KIT_ENV];
  const kit = rawKit === undefined ? SANDBOX_DEFAULT_KIT : rawKit.trim();
  const networkHosts: string[] = [];
  for (const host of (env[WORKER_SANDBOX_NETWORK_ENV] ?? "").split(",")) {
    const trimmed = host.trim();
    if (trimmed && !networkHosts.includes(trimmed)) networkHosts.push(trimmed);
  }
  return { kit, networkHosts };
}

/** Result of the `sbx version` capability probe (detection only; never installs anything). */
export interface SandboxProbe {
  available: boolean;
  version?: string;
  reason?: SandboxReason;
}

/** Spawn seam: the only way the manager talks to `sbx`, injectable for fake-`sbx` tests. */
export type SandboxSpawnFn = (
  file: string,
  args: string[],
  options?: { env?: Record<string, string>; stdio?: ["pipe", "pipe", "pipe"] },
) => ChildProcessWithoutNullStreams;

export interface SandboxManagerOptions {
  /** Stable Worker identity input for owned-sandbox naming (preferred over the host fallback). */
  workerId?: string;
  /** Fallback naming input when no Worker id is known yet: hostname + state directory. */
  stateDirectory?: string;
  hostname?: string;
  /** Explicit `sbx` binary path; otherwise resolved through `Bun.which`/PATH like agent commands. */
  binary?: string;
  /** PATH lookup seam (defaults to `Bun.which`, then a PATH scan). */
  which?: (command: string) => string | null;
  /** Environment handed to the host-side `sbx` client itself (never forwarded into the guest). */
  clientEnv?: Record<string, string>;
  spawn?: SandboxSpawnFn;
  now?: () => number;
  /** Guest workspace path linked to the mount (tests point it at a temp directory). */
  guestWorkspacePath?: string;
  /** Background idle-sweep cadence; defaults to {@link SANDBOX_IDLE_SWEEP_INTERVAL_MS}. */
  idleSweepIntervalMs?: number;
}

export interface EnsureSandboxInput {
  name: string;
  kit: string;
  mountPath: string;
  networkHosts?: string[];
}

export interface RunSandboxExecInput {
  name: string;
  argv: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdin?: Uint8Array | string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface SandboxExecCapture {
  exitCode: number | null;
  stdout: Uint8Array;
  stderr: Uint8Array;
  timedOut: boolean;
  truncated: boolean;
}

interface SandboxMeta {
  kit?: string;
  mountPath?: string;
  lastUsed: number;
  dirty?: boolean;
  /** Whether the conventional guest workspace path now links to this sandbox's mount. */
  workspaceLink?: boolean;
}

interface NativeEntry {
  name: string;
  lastUsed: number;
  dirty?: boolean;
}

interface CaptureResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  truncated: boolean;
  error?: Error;
}

/**
 * Owns every `sbx` invocation for this Worker: detection, deterministic Radium-owned naming,
 * lazy create/reuse/remove, per-sandbox network policy, one-shot and long-lived `exec`, orphan
 * sweep, and the native (chat, directory) sandbox registry. Sandbox state stays Worker-local;
 * only availability/version and fixed failure reasons ever leave the process.
 */
export class SandboxManager {
  private workerHash8: string;
  private binaryPath?: string;
  private probeCache?: { at: number; probe: SandboxProbe };
  private probeInFlight?: Promise<SandboxProbe>;
  private readonly ensuring = new Map<string, Promise<string>>();
  private readonly meta = new Map<string, SandboxMeta>();
  private readonly nativeBySession = new Map<string, NativeEntry>();
  private idleTimer?: ReturnType<typeof setInterval>;
  private idleSweepInFlight?: Promise<{ native: string[]; orphans: string[] }>;
  private startupSweepComplete = false;

  constructor(private readonly options: SandboxManagerOptions = {}) {
    this.workerHash8 = this.hashWorker(options.workerId, options.stateDirectory);
    if (options.binary) this.binaryPath = options.binary;
  }

  private hashWorker(workerId: string | undefined, stateDirectory: string | undefined): string {
    const input = workerId
      ? `worker:${workerId}`
      : `host:${this.options.hostname ?? hostname()}:${stateDirectory ?? ""}`;
    return createHash("sha256").update(input).digest("hex").slice(0, 8);
  }

  /**
   * Point naming at the enrolled Worker id once known. Safe before any sandbox is created (the
   * `cli/start` wiring does this right after the trust anchor opens); a no-op afterwards.
   */
  setWorkerId(workerId: string): void {
    if (this.meta.size || this.nativeBySession.size) return;
    this.workerHash8 = this.hashWorker(workerId, this.options.stateDirectory);
  }

  /** The eight hex characters scoping this Worker's sandbox names. */
  get workerHash(): string {
    return this.workerHash8;
  }

  /** The resolved `sbx` binary, when a probe (or an explicit option) already found one. */
  binary(): string | undefined {
    return this.binaryPath ?? this.resolveBinary();
  }

  private resolveBinary(): string | undefined {
    if (this.options.which) {
      const found = this.options.which("sbx");
      if (found) this.binaryPath = found;
      return this.binaryPath;
    }
    const bun = (globalThis as { Bun?: { which?: (command: string) => string | null } }).Bun;
    if (bun?.which) {
      const found = bun.which("sbx");
      if (found) this.binaryPath = found;
      return this.binaryPath;
    }
    for (const directory of (process.env.PATH ?? "").split(delimiter)) {
      if (!directory) continue;
      const candidate = join(directory, "sbx");
      try {
        accessSync(candidate, fsConstants.X_OK);
        if (statSync(candidate).isFile()) {
          this.binaryPath = candidate;
          return candidate;
        }
      } catch {
        // Keep scanning PATH.
      }
    }
    return undefined;
  }

  private clientEnvironment(): Record<string, string> {
    if (this.options.clientEnv) return { ...this.options.clientEnv };
    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  private spawnFn(): SandboxSpawnFn {
    return this.options.spawn ?? ((file, args, opts) => spawn(file, args, opts));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * Probe `sbx version` once per report cycle (cached briefly, shared while in flight). Detection
   * only: it never installs, updates or signs in.
   */
  probe(force = false): Promise<SandboxProbe> {
    const cached = this.probeCache;
    if (!force && cached && this.now() - cached.at < PROBE_TTL_MS)
      return Promise.resolve(cached.probe);
    this.probeInFlight ??= this.runProbe().finally(() => {
      this.probeInFlight = undefined;
    });
    return this.probeInFlight;
  }

  private async runProbe(): Promise<SandboxProbe> {
    const binary = this.binaryPath ?? this.resolveBinary();
    const finish = (probe: SandboxProbe): SandboxProbe => {
      this.probeCache = { at: this.now(), probe };
      return probe;
    };
    if (!binary) return finish({ available: false, reason: "sandbox_unavailable" });
    const result = await this.runCapture(binary, ["version"], { timeoutMs: 5_000, maxBytes: 4096 });
    if (result.error || result.exitCode !== 0) {
      return finish({ available: false, reason: "sandbox_unavailable" });
    }
    const parsed = parseSandboxVersion(
      `${result.stdout.toString("utf8")}\n${result.stderr.toString("utf8")}`,
    );
    if (!parsed) return finish({ available: false, reason: "sandbox_unavailable" });
    this.binaryPath = binary;
    if (!versionAtLeast(parsed.parts, [0, 39, 0])) {
      return finish({ available: false, version: parsed.version, reason: "sandbox_too_old" });
    }
    return finish({ available: true, version: parsed.version });
  }

  /** Presence capability: probe result plus the native kit in effect. */
  async capability(
    config: SandboxWorkerConfig = resolveSandboxConfig(),
  ): Promise<WorkerSandboxCapability> {
    const probe = await this.probe();
    if (!config.kit) {
      return {
        available: false,
        ...(probe.version ? { version: probe.version } : {}),
        reason: "sandbox_kit_unconfigured",
      };
    }
    return {
      available: probe.available,
      ...(probe.version ? { version: probe.version } : {}),
      kit: config.kit,
      ...(probe.available ? {} : { reason: probe.reason ?? "sandbox_unavailable" }),
    };
  }

  /** Deterministic Radium-owned name: `radium-<workerHash8>-<kind>-<hash24(key)>` (≤ 63 chars). */
  sandboxName(kind: SandboxKind, key: string): string {
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
    return `radium-${this.workerHash8}-${kind}-${hash}`;
  }

  /** Whether `name` is one of this Worker's deterministic sandboxes. */
  isOwned(name: string): boolean {
    return (
      name.startsWith(`radium-${this.workerHash8}-`) &&
      /^radium-[0-9a-f]{8}-(?:acp|native|probe)-[0-9a-f]{24}$/.test(name)
    );
  }

  private async requireBinary(): Promise<string> {
    const probe = await this.probe();
    if (!probe.available || !this.binaryPath) {
      throw new SandboxError(probe.reason ?? "sandbox_unavailable");
    }
    return this.binaryPath;
  }

  private async runCapture(
    file: string,
    args: string[],
    options: { stdin?: Uint8Array | string; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<CaptureResult> {
    const maxBytes = options.maxBytes ?? DEFAULT_CAPTURE_BYTES;
    return new Promise<CaptureResult>((resolve) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawnFn()(file, args, {
          env: this.clientEnvironment(),
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        resolve({
          exitCode: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          timedOut: false,
          truncated: false,
          error: error instanceof Error ? error : new Error("spawn failed"),
        });
        return;
      }
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      const timer = options.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 1_000).unref?.();
          }, options.timeoutMs)
        : undefined;
      timer?.unref?.();
      const finish = (exitCode: number | null, error?: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({
          exitCode,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          timedOut,
          truncated,
          ...(error ? { error } : {}),
        });
      };
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdoutBytes < maxBytes) {
          const keep = chunk.subarray(0, maxBytes - stdoutBytes);
          stdout.push(Buffer.from(keep));
          stdoutBytes += keep.byteLength;
        }
        if (chunk.byteLength > 0 && stdoutBytes >= maxBytes) truncated = true;
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBytes < maxBytes) {
          const keep = chunk.subarray(0, maxBytes - stderrBytes);
          stderr.push(Buffer.from(keep));
          stderrBytes += keep.byteLength;
        }
        if (chunk.byteLength > 0 && stderrBytes >= maxBytes) truncated = true;
      });
      child.once("error", (error) => finish(null, error));
      child.once("close", (code) => finish(code));
      // Swallow stdin EPIPE if the child exits before reading it; exit/error still arrive via close/error.
      child.stdin.on("error", () => {});
      if (options.stdin !== undefined) child.stdin.end(options.stdin);
      else child.stdin.end();
    });
  }

  /** `sbx ls -q` names; throws the fixed sandbox reason when the listing itself fails. */
  async listSandboxes(): Promise<string[]> {
    const binary = await this.requireBinary();
    const result = await this.runCapture(binary, ["ls", "-q"], {
      timeoutMs: 15_000,
      maxBytes: 64 * 1024,
    });
    if (result.error) throw new SandboxError("sandbox_unavailable", { exitCode: result.exitCode });
    if (result.exitCode !== 0) throw sandboxErrorForExit(result.exitCode, "sandbox_unavailable");
    return result.stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  /**
   * Lazily create (or reuse) one sandbox with `mountPath` mounted at its real path, then apply its
   * network allowlist. A sandbox a previous timed-out call marked dirty is removed and recreated.
   */
  ensureSandbox(input: EnsureSandboxInput): Promise<string> {
    const inFlight = this.ensuring.get(input.name);
    if (inFlight) return inFlight;
    const work = this.ensureSandboxSerial(input).finally(() => {
      if (this.ensuring.get(input.name) === work) this.ensuring.delete(input.name);
    });
    this.ensuring.set(input.name, work);
    return work;
  }

  private async ensureSandboxSerial(input: EnsureSandboxInput): Promise<string> {
    const binary = await this.requireBinary();
    if (!input.kit) throw new SandboxError("sandbox_kit_unconfigured");
    let exists = false;
    try {
      exists = (await this.listSandboxes()).includes(input.name);
    } catch {
      throw new SandboxError("sandbox_create_failed");
    }
    if (this.meta.get(input.name)?.dirty) {
      await this.removeSandbox(input.name);
      exists = false;
    }
    // The selection's directory is the host source; inside the guest the workspace is always
    // the conventional guest path. sbx mounts the primary workspace at its host path (a remap
    // target is rejected), so create carries the same directory twice: primary at its real
    // path (signed host cwd values keep resolving) plus an additional mount at the guest
    // workspace path. Kits/versions that refuse the additional mount fall back to primary-only
    // below, where the guest path is linked instead. Non-POSIX host paths skip the additional
    // mount (its `PATH:TARGET` form would be ambiguous).
    const guestPath = this.options.guestWorkspacePath ?? SANDBOX_GUEST_WORKSPACE;
    const dualMount =
      input.mountPath.startsWith("/") && input.mountPath !== guestPath
        ? `${input.mountPath}:${guestPath}`
        : undefined;
    let guestMounted = false;
    if (!exists) {
      // First create resolves/pulls the kit image (the "spin-off" users notice): allow minutes,
      // and if the local client times out or fails, re-check first — the daemon often finished
      // anyway, and a second create against an existing name would fail spuriously.
      const shapes: string[][] = [
        [input.mountPath, ...(dualMount ? [dualMount] : [])],
        [input.mountPath],
      ].filter((shape, index) => index === 0 || dualMount !== undefined);
      let createdNow = false;
      let lastFailure: CaptureResult | undefined;
      for (const shape of shapes) {
        if (createdNow) break;
        const created = await this.runCapture(
          binary,
          ["create", "--name", input.name, input.kit, ...shape],
          { timeoutMs: SANDBOX_CREATE_TIMEOUT_MS, maxBytes: 4096 },
        );
        if (!created.error && created.exitCode === 0) {
          createdNow = true;
          guestMounted = dualMount !== undefined && shape.length > 1;
          break;
        }
        lastFailure = created;
        const listed = await this.listSandboxes().catch(() => [] as string[]);
        if (listed.includes(input.name)) {
          createdNow = true;
          guestMounted = dualMount !== undefined && shape.length > 1;
          break;
        }
      }
      if (!createdNow) {
        throw lastFailure?.error
          ? new SandboxError("sandbox_create_failed")
          : sandboxErrorForExit(lastFailure?.exitCode);
      }
      exists = createdNow;
    }
    const hosts = [
      ...new Set((input.networkHosts ?? []).map((host) => host.trim()).filter(Boolean)),
    ];
    if (hosts.length > 0) {
      const policy = await this.runCapture(
        binary,
        ["policy", "allow", "network", "--sandbox", input.name, hosts.join(",")],
        { timeoutMs: 15_000, maxBytes: 4096 },
      );
      if (policy.error || policy.exitCode !== 0) {
        throw policy.error
          ? new SandboxError("sandbox_create_failed")
          : sandboxErrorForExit(policy.exitCode);
      }
    }
    // Guest workspace usability, once per sandbox: a real additional mount (above) wins; for
    // primary-only sandboxes (fallback shape, or created before dual mounting) link the
    // conventional guest path to the mount instead. Best-effort: kits whose workspace
    // directory already holds files keep it untouched and simply report no guest workspace.
    let workspaceLink = this.meta.get(input.name)?.workspaceLink;
    if (workspaceLink === undefined) {
      workspaceLink = guestMounted
        ? true
        : await this.linkGuestWorkspace(binary, input.name, input.mountPath).catch(() => false);
    }
    this.meta.set(input.name, {
      kit: input.kit,
      mountPath: input.mountPath,
      lastUsed: this.now(),
      workspaceLink,
    });
    return input.name;
  }

  /**
   * Point {@link SANDBOX_GUEST_WORKSPACE} at the mount when it is only an empty template
   * directory (or a stale symlink), inside the guest. The `SANDBOX_NAME` guard keeps fake-sbx
   * test proxies (real host `sh`) from ever touching the host filesystem at that path.
   */
  private async linkGuestWorkspace(
    binary: string,
    name: string,
    mountPath: string,
  ): Promise<boolean> {
    const guestPath = this.options.guestWorkspacePath ?? SANDBOX_GUEST_WORKSPACE;
    const script = [
      '[ -n "$SANDBOX_NAME" ] || exit 3',
      `ws=${JSON.stringify(guestPath)}`,
      'if [ -L "$ws" ]; then ln -sfn "$1" "$ws";',
      'elif [ -d "$ws" ] && [ -z "$(ls -A "$ws" 2>/dev/null)" ]; then rmdir "$ws" && ln -s "$1" "$ws";',
      "else exit 3; fi",
    ].join("\n");
    const result = await this.runCapture(
      binary,
      ["exec", "-i", name, "sh", "-c", script, "sh", mountPath],
      { timeoutMs: 15_000, maxBytes: 4096 },
    );
    return !result.error && result.exitCode === 0;
  }

  /** Remove one sandbox (`sbx rm --force`); best-effort, never throws. */
  async removeSandbox(name: string): Promise<boolean> {
    this.meta.delete(name);
    const binary = this.binaryPath ?? this.resolveBinary();
    if (!binary) return false;
    try {
      const result = await this.runCapture(binary, ["rm", "--force", name], {
        timeoutMs: 15_000,
        maxBytes: 4096,
      });
      return !result.error && result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /** This Worker's sandboxes bound to no live session (foreign sandboxes are never listed). */
  async listOwnedOrphans(liveNames: Iterable<string> = []): Promise<string[]> {
    const live = new Set<string>([...liveNames, ...this.liveNativeNames()]);
    let all: string[];
    try {
      all = await this.listSandboxes();
    } catch {
      return [];
    }
    return all.filter((name) => this.isOwned(name) && !live.has(name));
  }

  /** Remove every owned orphan; returns the names actually removed. Best-effort per sandbox. */
  async sweepOrphans(liveNames: Iterable<string> = []): Promise<string[]> {
    const orphans = await this.listOwnedOrphans(liveNames);
    const removed: string[] = [];
    for (const name of orphans) if (await this.removeSandbox(name)) removed.push(name);
    return removed;
  }

  /**
   * The ACP host calls this after its startup orphan sweep establishes the live-session set.
   * Until then the periodic sweep must not delete owned sandboxes it cannot attribute (warm
   * ACP sessions rebind deterministic names the manager has not ensured yet).
   */
  markStartupSweepComplete(): void {
    this.startupSweepComplete = true;
  }

  /**
   * One background-cron tick: remove native sandboxes idle past {@link SANDBOX_NATIVE_IDLE_MS},
   * then (once {@link markStartupSweepComplete} ran) retry owned names still present in `sbx`
   * but no longer tracked here — failed removals and leftovers. ACP session sandboxes tracked
   * in `meta` are never touched by the orphan half. Overlapping ticks share one run.
   */
  sweepIdle(): Promise<{ native: string[]; orphans: string[] }> {
    this.idleSweepInFlight ??= this.sweepIdleSerial().finally(() => {
      this.idleSweepInFlight = undefined;
    });
    return this.idleSweepInFlight;
  }

  private async sweepIdleSerial(): Promise<{ native: string[]; orphans: string[] }> {
    const native = await this.sweepNativeIdle();
    const orphans = this.startupSweepComplete
      ? await this.sweepOrphans([...this.meta.keys(), ...this.liveNativeNames()])
      : [];
    return { native, orphans };
  }

  /** Start the periodic idle sweep (idempotent; unref'd so it never keeps the process alive). */
  startIdleSweep(): void {
    if (this.idleTimer) return;
    const intervalMs = this.options.idleSweepIntervalMs ?? SANDBOX_IDLE_SWEEP_INTERVAL_MS;
    if (intervalMs <= 0) return;
    this.idleTimer = setInterval(() => {
      void this.sweepIdle().catch(() => undefined);
    }, intervalMs);
    this.idleTimer.unref?.();
  }

  /** Stop the periodic idle sweep (idempotent). */
  stopIdleSweep(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
  }

  private execArgs(
    input: { argv: string[]; env?: Record<string, string | undefined>; cwd?: string },
    name: string,
  ): string[] {
    const args = ["exec", "-i"];
    if (input.cwd) args.push("-w", input.cwd);
    for (const [key, value] of Object.entries(input.env ?? {})) {
      if (value === undefined || forbiddenAgentEnv(key) || /^RADIUM_/i.test(key)) continue;
      args.push("-e", `${key}=${value}`);
    }
    // Kits that read WORKSPACE_DIR expect the conventional guest path; sbx sets it to the host
    // mount path, which also works, so only override when the guest workspace is usable (dual
    // mount or link) and the caller did not choose a value.
    if (
      this.meta.get(name)?.workspaceLink &&
      input.env?.WORKSPACE_DIR === undefined &&
      !forbiddenAgentEnv("WORKSPACE_DIR")
    ) {
      args.push(
        "-e",
        `WORKSPACE_DIR=${this.options.guestWorkspacePath ?? SANDBOX_GUEST_WORKSPACE}`,
      );
    }
    args.push(name, ...input.argv);
    return args;
  }

  /**
   * One-shot `sbx exec -i` capture: feeds `stdin`, bounds both streams, and kills the local attach
   * on timeout. Exit codes pass through (125 sandbox missing, 127 command missing) for callers to
   * map onto fixed reasons; a missing `sbx` binary throws {@link SandboxError} instead.
   */
  async runExecCapture(input: RunSandboxExecInput): Promise<SandboxExecCapture> {
    const binary = await this.requireBinary();
    const result = await this.runCapture(binary, this.execArgs(input, input.name), {
      stdin: input.stdin,
      timeoutMs: input.timeoutMs,
      maxBytes: input.maxOutputBytes ?? DEFAULT_CAPTURE_BYTES,
    });
    if (result.error) throw new SandboxError("sandbox_unavailable", { exitCode: result.exitCode });
    return {
      exitCode: result.timedOut ? null : result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      truncated: result.truncated,
    };
  }

  /**
   * Long-lived `sbx exec -i` child for ACP stdio. The caller owns the child (kill/stop it as a
   * host agent process); the sandbox itself is untouched by child exit (idle stop never removes).
   */
  execStdio(input: RunSandboxExecInput): ChildProcessWithoutNullStreams {
    const binary = this.binaryPath ?? this.resolveBinary();
    if (!binary) throw new SandboxError("sandbox_unavailable");
    // Agent kits expect to start in the conventional guest workspace; the signed ACP session
    // cwd (host path) still resolves through the primary mount.
    const cwd = input.cwd ?? this.guestWorkspaceFor(input.name);
    return this.spawnFn()(binary, this.execArgs({ ...input, cwd }, input.name), {
      env: this.clientEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  /** The guest workspace path for a sandbox whose guest workspace is usable, else `undefined`. */
  guestWorkspaceFor(name: string): string | undefined {
    return this.meta.get(name)?.workspaceLink
      ? (this.options.guestWorkspacePath ?? SANDBOX_GUEST_WORKSPACE)
      : undefined;
  }

  /** Deterministic native-harness sandbox name for one sealed-task session id. */
  nativeName(sessionId: string): string {
    return this.sandboxName("native", `native:${sessionId}`);
  }

  /** Create/reuse the native sandbox of a session and refresh its idle clock. */
  async ensureNative(
    sessionId: string,
    input: { kit: string; mountPath: string; networkHosts?: string[] },
  ): Promise<string> {
    if (!input.kit) throw new SandboxError("sandbox_kit_unconfigured");
    const name = this.nativeName(sessionId);
    const existing = this.nativeBySession.get(sessionId);
    if (existing?.dirty) {
      await this.removeSandbox(name);
      this.nativeBySession.delete(sessionId);
    }
    await this.ensureSandbox({ name, ...input });
    this.nativeBySession.set(sessionId, { name, lastUsed: this.now() });
    return name;
  }

  /** Refresh a native session's idle clock after a successful call. */
  touchNative(sessionId: string): void {
    const entry = this.nativeBySession.get(sessionId);
    if (entry) entry.lastUsed = this.now();
  }

  /** Mark a native sandbox dirty (e.g. after a Bash timeout) so next use recreates it. */
  markNativeDirty(sessionId: string): void {
    const entry = this.nativeBySession.get(sessionId);
    if (entry) entry.dirty = true;
    const meta = this.meta.get(this.nativeName(sessionId));
    if (meta) meta.dirty = true;
  }

  /** Forget a native sandbox's bookkeeping without removing it (its name may still be live). */
  forgetNative(sessionId: string): void {
    this.nativeBySession.delete(sessionId);
  }

  /** Remove one session's native sandbox (executor close, backend flip); best-effort. */
  async removeNative(sessionId: string): Promise<boolean> {
    const entry = this.nativeBySession.get(sessionId);
    this.nativeBySession.delete(sessionId);
    return this.removeSandbox(entry?.name ?? this.nativeName(sessionId));
  }

  /** Names of the native sandboxes this process currently owns (orphan-sweep protection). */
  liveNativeNames(): string[] {
    return [...this.nativeBySession.values()].map((entry) => entry.name);
  }

  /** Remove native sandboxes idle longer than `idleMs`; returns the names removed. */
  async sweepNativeIdle(idleMs: number = SANDBOX_NATIVE_IDLE_MS): Promise<string[]> {
    const now = this.now();
    const removed: string[] = [];
    for (const [sessionId, entry] of [...this.nativeBySession]) {
      if (now - entry.lastUsed <= idleMs) continue;
      if (await this.removeNative(sessionId)) removed.push(entry.name);
    }
    return removed;
  }
}
