import { userInfo } from "node:os";
import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import { LocalAiError, type LocalAiErrorCode } from "../errors.js";
import type {
  LocalAiDeps,
  ModelState,
  OperationOptions,
  OperationProgress,
  PrivilegedRunner,
  ProcessRunResult,
} from "../types.js";

/*
 * Shared Docker runner for the vLLM and custom-image adapters. Every invocation is an argv
 * array through the injected process runner — never a shell string — and failures surface only
 * as fixed `LocalAiError` codes, so engine free text and any argv (custom-image env values are
 * passed as `-e NAME=value` by the adapter) never leak into reports or error messages.
 */

/** `docker ps --format` template: container name, a space, then the free-form status text. */
export const DOCKER_PS_FORMAT = "{{.Names}} {{.Status}}" as const;

/** Options forwarded to the injected process runner for one Docker invocation. */
export interface DockerRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: Record<string, string>;
}

/** Captured result of one Docker invocation. */
export interface DockerRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** One row of `docker ps`, tolerantly parsed: name plus the raw status remainder. */
export interface DockerContainerInfo {
  name: string;
  status: string;
}

/** Whether the host `docker` binary answered, with its parsed version when available. */
export interface DockerAvailability {
  ok: boolean;
  version?: string;
  /**
   * The binary is present but the daemon socket refused this account (permission denied) —
   * Docker needs sudo/group access, which is a different remedy from installing Docker.
   */
  permissionDenied?: boolean;
}

/** Options for {@link pollHttpOk}. */
export interface HttpPollOptions {
  signal?: AbortSignal;
  /** Injected clock; the deadline is measured on it so tests can fail fast. */
  now?: () => number;
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * The subset of Docker operations the Docker-backed adapters need. `runContainer` takes the
 * arguments _after_ `docker run` (it prepends `run` itself); `run` takes the full argument
 * list after the binary. A missing/unspawnable binary throws
 * `LOCAL_AI_ENGINE_UNAVAILABLE`; a non-zero exit code is returned, not thrown.
 */
export interface DockerRunner {
  available(signal?: AbortSignal): Promise<DockerAvailability>;
  run(args: string[], options?: DockerRunOptions): Promise<DockerRunResult>;
  pullImage(image: string, options?: DockerRunOptions): Promise<DockerRunResult>;
  runContainer(args: string[], options?: DockerRunOptions): Promise<DockerRunResult>;
  stopContainer(name: string, options?: DockerRunOptions): Promise<DockerRunResult>;
  removeContainer(name: string, options?: DockerRunOptions): Promise<DockerRunResult>;
  listContainers(prefix: string, options?: DockerRunOptions): Promise<DockerContainerInfo[]>;
  logs(name: string, lines?: number, options?: DockerRunOptions): Promise<DockerRunResult>;
}

/** Report an operation's progress; a throwing listener must never fail the operation itself. */
export function reportOperationProgress(
  options: OperationOptions | undefined,
  state: OperationProgress["state"],
): void {
  try {
    options?.onProgress?.({ state });
  } catch {
    // Progress listeners are observers; engine work continues without them.
  }
}

/**
 * Slugify a model id for a Docker container name: lowercase, every run of non-alphanumerics
 * becomes one `-`, edge dashes are trimmed, and the result is length-bounded so any model id
 * yields a valid deterministic container name (`radium-vllm-<slug>`, `radium-custom-<slug>`).
 */
export function dockerContainerSlug(value: string): string {
  let slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  slug = slug.replace(/-{2,}/g, "-").slice(0, 80).replace(/-+$/, "");
  return slug.length > 0 ? slug : "model";
}

/** Map `docker ps` status text (`Up 2 minutes`, `Exited (0) …`) onto the harmonized states. */
export function dockerStatusState(status: string): ModelState {
  const normalized = status.trim().toLowerCase();
  if (normalized.startsWith("up")) return "loaded";
  if (normalized.startsWith("restarting")) return "starting";
  if (
    normalized.startsWith("exited") ||
    normalized.startsWith("created") ||
    normalized.startsWith("dead")
  ) {
    return "stopped";
  }
  return "unknown";
}

/**
 * The machine-local state directory convention shared by the Docker adapters: the deps'
 * `stateDirectory`, else `<homeDir>/.local/share/radium-local-ai`, else that same relative
 * convention (a last resort when neither input was supplied).
 */
export function localAiStateDirectory(
  deps: Pick<LocalAiDeps, "stateDirectory" | "homeDir">,
): string {
  if (deps.stateDirectory) return deps.stateDirectory;
  if (deps.homeDir) return join(deps.homeDir, ".local/share/radium-local-ai");
  return join(".local/share/radium-local-ai");
}

/** How many log lines a bounded tail may carry, whatever the caller asked for. */
export function boundedLogCount(requested: number | undefined): number {
  const value = requested === undefined ? 100 : requested;
  if (!Number.isFinite(value)) return 100;
  return Math.max(0, Math.min(Math.trunc(value), 200));
}

/** The last {@link boundedLogCount} lines of `text`, dropping the empty line a trailing newline leaves. */
export function boundedLogLines(text: string, requested?: number): string[] {
  const count = boundedLogCount(requested);
  if (count === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-count);
}

/** Drain a health response body best-effort so keep-alive sockets return to the pool promptly. */
async function drainBestEffort(response: Response): Promise<void> {
  try {
    await response.text();
  } catch {
    // Draining is cosmetic; the OK status already proved the endpoint healthy.
  }
}

/**
 * Poll each URL in turn until one answers OK or the deadline (measured on the injected clock)
 * passes. The first round runs immediately, so an already-up engine costs no delay; tests that
 * need a fast failure advance the injected clock instead of waiting out the real deadline.
 */
export async function pollHttpOk(
  fetchFn: typeof fetch,
  urls: string[],
  options: HttpPollOptions = {},
): Promise<boolean> {
  if (urls.length === 0) return false;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = now() + timeoutMs;
  for (;;) {
    if (options.signal?.aborted) return false;
    for (const url of urls) {
      try {
        const response = await fetchFn(url, { signal: options.signal });
        if (response.ok) {
          await drainBestEffort(response);
          return true;
        }
      } catch {
        // Try the next URL (or the next round) — unreachable is the expected early state.
      }
      if (options.signal?.aborted) return false;
    }
    if (now() >= deadline) return false;
    const timer = Promise.withResolvers<void>();
    const onAbort = () => {
      clearTimeout(handle);
      timer.resolve();
    };
    const handle = setTimeout(onAbort, intervalMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    await timer.promise;
    clearTimeout(handle);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** In-flight/waiting request counts parsed from a Prometheus `/metrics` payload. */
export interface ServingRequestGauges {
  active?: number;
  waiting?: number;
}

/**
 * Parse vLLM-family request gauges (`vllm:num_requests_running` / `_waiting`, colon or
 * underscore spelling across versions) from Prometheus text, summing every series (data-parallel
 * engines emit one per engine core). Absent series stay absent — callers must not read a missing
 * gauge as zero requests. Pure text parsing: no engine object leaks past this boundary.
 */
export function parseServingRequestGauges(text: string): ServingRequestGauges {
  let active: number | undefined;
  let waiting: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#")) continue;
    const match =
      /^vllm[:_]num_requests_(running|waiting)(?:\{[^}]*\})?\s+(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*$/.exec(
        line.trim(),
      );
    if (match === null) continue;
    const value = Number(match[2]);
    if (!Number.isFinite(value)) continue;
    if (match[1] === "running") {
      active = (active ?? 0) + Math.max(0, Math.round(value));
    } else {
      waiting = (waiting ?? 0) + Math.max(0, Math.round(value));
    }
  }
  const gauges: ServingRequestGauges = {};
  if (active !== undefined) gauges.active = active;
  if (waiting !== undefined) gauges.waiting = waiting;
  return gauges;
}

/**
 * Whether a Docker CLI result failed because the daemon socket refused this account. The
 * check reads only the CLI's own output text on this host (never reported anywhere): the
 * socket-permission wording is stable across Docker versions, and a permission refusal must
 * never be misreported as Docker missing or unreachable.
 */
export function dockerPermissionDenied(
  result: Pick<DockerRunResult, "stdout" | "stderr">,
): boolean {
  return `${result.stdout}\n${result.stderr}`.toLowerCase().includes("permission denied");
}

/**
 * The fixed error code for a failed Docker invocation: a socket permission refusal is always
 * the sudo outcome (its remedy is group access, offered from the error itself); anything else
 * keeps the caller's failure code.
 */
export function dockerFailureCode(
  result: Pick<DockerRunResult, "stdout" | "stderr">,
  fallback: LocalAiErrorCode,
): LocalAiErrorCode {
  return dockerPermissionDenied(result) ? "LOCAL_AI_SUDO_REQUIRED" : fallback;
}

/** The first `Version:` (plain) or `"Version":` (JSON) value in `docker version` output. */
function dockerVersionFromOutput(text: string): string | undefined {
  const plain = /Version:\s*([^\s]+)/.exec(text);
  if (plain?.[1]) return plain[1].replace(/,+$/, "");
  const json = /"Version"\s*:\s*"([^"]+)"/.exec(text);
  return json?.[1];
}

/** Wrap a process-runner failure as a fixed code; spawn-missing reads as engine-unavailable. */
function wrapProcessError(error: unknown): LocalAiError {
  if (error instanceof LocalAiError) return error;
  const message = error instanceof Error ? error.message : "";
  const code =
    typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  if (code === "ENOENT" || code === "ENOTDIR" || message.includes("ENOENT")) {
    return new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
  }
  return new LocalAiError("LOCAL_AI_FAILED");
}

/** Package-manager install lines for Docker itself, one argv array each, in run order. */
const DOCKER_PACKAGE_INSTALLS: Record<string, string[][]> = {
  "apt-get": [["update"], ["install", "-y", "docker.io"]],
  dnf: [["install", "-y", "docker"]],
  pacman: [["-S", "--noconfirm", "docker"]],
};

/**
 * Install Docker through the host's privileged runner when a known package manager exists.
 * Runs argv arrays only (the runner feeds any password on stdin, never argv); Homebrew is
 * deliberately not attempted because it must not run under sudo. Returns whether every step
 * exited zero — callers still re-check `available()`, since a package install does not prove
 * the daemon started. No password supplied (no runner) or no known manager returns `false`
 * without running anything: the caller reports the sudo/instructions outcome instead.
 */
export async function installDockerWithPrivileges(
  deps: LocalAiDeps,
  runPrivileged: PrivilegedRunner | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (runPrivileged === undefined) return false;
  const resolved = resolveDeps(deps);
  for (const manager of Object.keys(DOCKER_PACKAGE_INSTALLS)) {
    const binary = resolved.which(manager);
    if (binary === null) continue;
    for (const args of DOCKER_PACKAGE_INSTALLS[manager] ?? []) {
      let result;
      try {
        result = await runPrivileged(binary, [...args], { signal, timeoutMs: 600_000 });
      } catch {
        return false;
      }
      if (result.exitCode !== 0) return false;
    }
    return true;
  }
  return false;
}

/** The account name to grant Docker group access to: injected env first, then the passwd entry. */
function workerAccountName(
  env: Record<string, string | undefined> | undefined,
): string | undefined {
  const fromEnv = env?.USER?.trim() || env?.LOGNAME?.trim();
  if (fromEnv) return fromEnv;
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

/**
 * Add the Worker's own account to the `docker` group through the privileged runner, verifying
 * with `id -nG` afterwards. This is the remedy for a Docker whose daemon socket refuses the
 * Worker account: the grant is permanent on the machine, but group membership only enters
 * processes started after it (a fresh login session), so the already-running Worker keeps
 * reporting the access remedy until it restarts — callers must not read `false` here as
 * "try installing Docker". No runner, no resolvable account, or a failed step returns
 * `false` without running anything more.
 */
export async function grantDockerGroupWithPrivileges(
  deps: LocalAiDeps,
  runPrivileged: PrivilegedRunner | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (runPrivileged === undefined) return false;
  const resolved = resolveDeps(deps);
  const user = workerAccountName(resolved.env);
  if (user === undefined || !/^[A-Za-z0-9._-]+$/.test(user)) return false;
  const usermod = resolved.which("usermod");
  if (usermod === null) return false;
  let granted: ProcessRunResult;
  try {
    granted = await runPrivileged(usermod, ["-aG", "docker", user], { signal, timeoutMs: 120_000 });
  } catch {
    return false;
  }
  if (granted.exitCode !== 0) return false;
  const id = resolved.which("id");
  if (id === null) return true;
  let groups: ProcessRunResult;
  try {
    groups = await runPrivileged(id, ["-nG", user], { signal, timeoutMs: 120_000 });
  } catch {
    return false;
  }
  return groups.exitCode === 0 && groups.stdout.trim().split(/\s+/).includes("docker");
}

/**
 * Pull one image through the privileged runner (the install-time remedy while the Worker
 * process itself still lacks docker-group access). Returns `undefined` when no runner was
 * supplied or the privileged run itself failed to execute — callers report the sudo outcome
 * for those; a non-zero exit code is returned for the caller to read as a download failure.
 */
export async function pullDockerImageWithPrivileges(
  deps: LocalAiDeps,
  runPrivileged: PrivilegedRunner | undefined,
  image: string,
  signal?: AbortSignal,
): Promise<ProcessRunResult | undefined> {
  if (runPrivileged === undefined) return undefined;
  const resolved = resolveDeps(deps);
  const binary = resolved.dockerBinary ?? resolved.which("docker") ?? "docker";
  try {
    return await runPrivileged(binary, ["pull", image], { signal, timeoutMs: 600_000 });
  } catch {
    return undefined;
  }
}

/**
 * Make `images` present for a Docker-backed install, branching on how Docker answered:
 * permission-denied socket (grant the docker group, then pull under the same one-command
 * privilege — the running Worker picks the group up only in a fresh login session), Docker
 * otherwise unreachable (install Docker itself through the privileged runner, then pull
 * normally), or Docker reachable (pull normally). Failures surface only as fixed codes: the
 * sudo outcome when no/working privilege is unavailable, download failure otherwise.
 */
export async function ensureDockerImagesForInstall(
  deps: LocalAiDeps,
  runner: DockerRunner,
  availability: DockerAvailability,
  images: readonly string[],
  runPrivileged: PrivilegedRunner | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (!availability.ok && availability.permissionDenied) {
    const granted = await grantDockerGroupWithPrivileges(deps, runPrivileged, signal);
    if (!granted) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
    for (const image of images) {
      const pulled = await pullDockerImageWithPrivileges(deps, runPrivileged, image, signal);
      if (pulled === undefined) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
      if (pulled.exitCode !== 0) throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED");
    }
    return;
  }
  if (!availability.ok) {
    const installed = await installDockerWithPrivileges(deps, runPrivileged, signal);
    const ready = installed ? await runner.available(signal) : { ok: false };
    if (!ready.ok) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
  }
  for (const image of images) {
    const result = await runner.pullImage(image, { signal });
    if (result.exitCode !== 0) {
      throw new LocalAiError(dockerFailureCode(result, "LOCAL_AI_DOWNLOAD_FAILED"));
    }
  }
}

/**
 * Create the shared Docker runner over `deps`. The binary is `deps.dockerBinary` when set,
 * else resolved per call through `deps.which("docker")` (so a changing PATH or a stub `which`
 * is honored); resolution failure makes `available()` report `ok: false` and every other
 * operation throw `LOCAL_AI_ENGINE_UNAVAILABLE`. Nothing here installs or pulls anything
 * beyond the explicit `pullImage` a caller asks for.
 */
export function createDockerRunner(deps: LocalAiDeps): DockerRunner {
  const resolved = resolveDeps(deps);

  function dockerBinary(): string | null {
    if (resolved.dockerBinary) return resolved.dockerBinary;
    try {
      return resolved.which("docker");
    } catch {
      return null;
    }
  }

  async function run(args: string[], options?: DockerRunOptions): Promise<DockerRunResult> {
    const binary = dockerBinary();
    if (binary === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    let result: DockerRunResult;
    try {
      result = await resolved.process.run(binary, [...args], options);
    } catch (error) {
      throw wrapProcessError(error);
    }
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.exitCode,
    };
  }

  async function available(signal?: AbortSignal): Promise<DockerAvailability> {
    if (dockerBinary() === null) return { ok: false };
    let result: DockerRunResult;
    try {
      result = await run(["version"], { signal });
    } catch {
      return { ok: false };
    }
    const version = dockerVersionFromOutput(`${result.stdout}\n${result.stderr}`);
    if (result.exitCode !== 0) {
      const permissionDenied = dockerPermissionDenied(result);
      return {
        ok: false,
        ...(version !== undefined ? { version } : {}),
        ...(permissionDenied ? { permissionDenied } : {}),
      };
    }
    return version === undefined ? { ok: true } : { ok: true, version };
  }

  async function listContainers(
    prefix: string,
    options?: DockerRunOptions,
  ): Promise<DockerContainerInfo[]> {
    const result = await run(
      ["ps", "-a", "--filter", `name=${prefix}`, "--format", DOCKER_PS_FORMAT],
      options,
    );
    if (result.exitCode !== 0) return [];
    const containers: DockerContainerInfo[] = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const split = trimmed.search(/\s/);
      const name = (split === -1 ? trimmed : trimmed.slice(0, split)).replace(/^\//, "");
      const status = split === -1 ? "" : trimmed.slice(split).trim();
      // The name filter matches substrings, so keep only our own prefix, tolerantly.
      if (name.startsWith(prefix)) containers.push({ name, status });
    }
    return containers;
  }

  return {
    available,
    run,
    pullImage(image, options) {
      return run(["pull", image], options);
    },
    runContainer(args, options) {
      return run(["run", ...args], options);
    },
    stopContainer(name, options) {
      return run(["stop", name], options);
    },
    removeContainer(name, options) {
      return run(["rm", name], options);
    },
    listContainers,
    logs(name, lines, options) {
      return run(["logs", "--tail", String(boundedLogCount(lines)), name], options);
    },
  };
}
