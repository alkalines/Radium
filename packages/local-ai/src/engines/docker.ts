import { join } from "node:path";

import { resolveDeps } from "../defaults.js";
import {
  boundedErrorDetail,
  errorDetailFromText,
  LOCAL_AI_ERROR_DETAIL_MAX_LINES,
  LocalAiError,
  type LocalAiErrorCode,
} from "../errors.js";
import type {
  HardwareDevice,
  LocalAiDeps,
  ModelState,
  OperationOptions,
  OperationProgress,
  PrivilegedRunner,
  ProcessRunResult,
} from "../types.js";

/*
 * Shared Docker runner for the vLLM and custom-image adapters. Every invocation is an argv
 * array through the injected process runner — never a shell string — and failures surface as
 * fixed `LocalAiError` codes, optionally with a bounded excerpt of the Docker CLI's own output
 * beside the code. Constructed argv is never captured (custom-image env values travel as
 * `-e NAME=value`), so no secret Radium supplied can leak through an excerpt.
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
  /**
   * Optional liveness probe checked between rounds (throttled): when it resolves `false` the
   * poll stops at once instead of burning the whole deadline on an engine that already died.
   */
  stillRunning?: () => Promise<boolean>;
}

/** Minimum spacing between liveness probes inside one {@link pollHttpOk} run (real clock). */
const LIVENESS_CHECK_INTERVAL_MS = 2_000;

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

/**
 * Whether a container still runs, from its `docker inspect` state read locally. Unknown reads
 * (inspect itself erroring, or an unparsable/empty status) count as running: the health
 * deadline stays the backstop, and a transient Docker hiccup must not abort a slow start —
 * only an explicit non-running state (`exited`, `created`, `dead`) stops the poll.
 */
/**
 * Whether a runtime image is already on this machine (`docker image inspect`); any failure
 * reads absent. Detection uses this so "available" means the engine is actually here, not
 * merely that Docker could pull it.
 */
export async function dockerImagePresent(
  runner: DockerRunner,
  image: string,
  options?: DockerRunOptions,
): Promise<boolean> {
  try {
    const result = await runner.run(["image", "inspect", image], options);
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

export async function dockerContainerRunning(
  runner: DockerRunner,
  name: string,
  options?: DockerRunOptions,
): Promise<boolean> {
  const result = await runner
    .run(["inspect", "-f", "{{.State.Status}}", name], options)
    .catch(() => undefined);
  if (result === undefined || result.exitCode !== 0) return true;
  const status = result.stdout.trim().toLowerCase();
  return status === "" || dockerStatusState(status) !== "stopped";
}

/** Map `docker ps` status text (`Up 2 minutes`, `Exited (0) …`) onto the harmonized states. */
export function dockerStatusState(status: string): ModelState {
  const normalized = status.trim().toLowerCase();
  if (normalized.startsWith("up")) return "loaded";
  if (normalized.startsWith("restarting")) return "starting";
  if (normalized.startsWith("removing")) return "removing";
  if (
    normalized.startsWith("exited") ||
    normalized.startsWith("created") ||
    normalized.startsWith("dead")
  ) {
    return "stopped";
  }
  return "unknown";
}

/** Only an exact Radium container match can be recovered after a failed HTTP probe. */
export async function offlineDockerDaemon(
  runner: DockerRunner,
  name: string,
  signal?: AbortSignal,
): Promise<"docker-stopped" | "docker-unresponsive" | undefined> {
  const containers = await runner.listContainers(name, { signal }).catch(() => []);
  const container = containers.find((entry) => entry.name === name);
  if (!container) return undefined;
  return dockerStatusState(container.status) === "loaded"
    ? "docker-unresponsive"
    : "docker-stopped";
}

/** Surface a CLI refusal immediately instead of polling a container that never started. */
export async function startDockerDaemon(
  runner: DockerRunner,
  name: string,
  action: "start" | "restart",
  signal?: AbortSignal,
): Promise<void> {
  const result = await runner.run([action, name], { signal });
  if (result.exitCode !== 0) {
    throw new LocalAiError(
      dockerFailureCode(result, "LOCAL_AI_ENGINE_UNAVAILABLE"),
      dockerErrorDetail(result),
    );
  }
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

/**
 * The bounded tail of one `docker logs` result across both streams: stdout first, then stderr,
 * so a closing traceback on stderr (where Python-family engines print theirs) stays at the end,
 * where the tail keeps it. A stream the container never wrote contributes nothing.
 */
export function boundedDockerLogLines(
  result: Pick<DockerRunResult, "stdout" | "stderr">,
  requested?: number,
): string[] {
  const separator =
    result.stdout.length > 0 && result.stderr.length > 0 && !result.stdout.endsWith("\n")
      ? "\n"
      : "";
  return boundedLogLines(`${result.stdout}${separator}${result.stderr}`, requested);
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
  let lastLivenessCheckAt = 0;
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
    if (options.stillRunning && Date.now() - lastLivenessCheckAt >= LIVENESS_CHECK_INTERVAL_MS) {
      lastLivenessCheckAt = Date.now();
      const running = await options.stillRunning().catch(() => true);
      if (!running) return false;
    }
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
 * Whether a failed Docker result says the image simply is not there (`No such image` /
 * `unable to find image`): for an uninstall the goal is already achieved, so this is a success
 * outcome, not a failure to report. Read locally from CLI output like the other Docker refusals.
 */
export function dockerImageAbsent(result: Pick<DockerRunResult, "stdout" | "stderr">): boolean {
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return text.includes("no such image") || text.includes("unable to find image");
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

/**
 * The bounded excerpt of a failed Docker invocation's own output (stderr first, where the CLI
 * explains itself). Only the CLI's printed text is captured — never the argv that produced it.
 */
export function dockerErrorDetail(result: Pick<DockerRunResult, "stdout" | "stderr">): string[] {
  return errorDetailFromText(`${result.stderr}\n${result.stdout}`);
}

/** A Python traceback's exception-summary line (`SomeError:` / `some.module.SomeException:` at column 0). */
const EXCEPTION_SUMMARY_LINE = /^[A-Za-z_][\w.]*(?:Error|Exception):/;

/**
 * Choose which raw log lines reach the bounded excerpt. A chained failure prints its root
 * cause first and the parent's wrapper chain last, so when the tail exceeds the excerpt bound
 * the selection anchors at the first exception-summary line — keeping its following context
 * plus the final wrapper lines — instead of only the last lines (which are pure wrapper
 * frames). Shorter tails, and tails with no exception line, keep every line for the bound to
 * trim as before.
 */
function excerptLinesForRootCause(lines: readonly string[]): string[] {
  if (lines.length <= LOCAL_AI_ERROR_DETAIL_MAX_LINES) return [...lines];
  const anchor = lines.findIndex((line) => EXCEPTION_SUMMARY_LINE.test(line));
  if (anchor === -1) return [...lines];
  const contextEnd = Math.min(lines.length, anchor + (LOCAL_AI_ERROR_DETAIL_MAX_LINES - 8));
  const selectedIndices = new Set<number>();
  for (let index = anchor; index < contextEnd; index += 1) selectedIndices.add(index);
  for (let index = Math.max(contextEnd, lines.length - 8); index < lines.length; index += 1) {
    selectedIndices.add(index);
  }
  return [...selectedIndices].sort((a, b) => a - b).map((index) => lines[index] ?? "");
}

/**
 * The bounded excerpt of one container's own logs, for attaching to a failed start: a deep
 * tail of `docker logs` across both streams (a Python engine's traceback lives on stderr, so
 * stdout alone would read as empty logs), anchored on the root-cause exception when the tail
 * overflows the excerpt bound, best effort (a logs failure leaves the excerpt absent rather
 * than masking the start failure).
 */
export async function dockerContainerLogDetail(
  runner: DockerRunner,
  name: string,
  options?: DockerRunOptions,
): Promise<string[] | undefined> {
  const logs = await runner.logs(name, 200, options).catch(() => undefined);
  if (logs === undefined) return undefined;
  return boundedErrorDetail(excerptLinesForRootCause(boundedDockerLogLines(logs, 200)));
}

/** GPU vendors the runner can pick Docker mechanics for; `unknown` keeps declared flags primary. */
export type DockerGpuVendor = "nvidia" | "amd" | "intel" | "ascend" | "unknown";

/**
 * Classify one enumerated device by vendor field first, then by name (Intel parts the host
 * collector does not enumerate still name themselves). Matching is substring-tolerant because
 * probes report display strings (`NVIDIA`, `AMD`, `Intel Arc A770`, `Radeon RX …`,
 * `Ascend910B3`).
 */
export function dockerGpuVendorOf(
  device: Pick<HardwareDevice, "vendor" | "name">,
): DockerGpuVendor {
  const text = `${device.vendor ?? ""} ${device.name ?? ""}`.toLowerCase();
  if (text.includes("nvidia") || text.includes("geforce")) return "nvidia";
  if (text.includes("ascend") || text.includes("davinci") || text.includes("huawei")) {
    return "ascend";
  }
  if (text.includes("amd") || text.includes("radeon") || text.includes("rocm")) return "amd";
  if (text.includes("intel") || text.includes("iris") || text.includes("arc")) return "intel";
  return "unknown";
}

/**
 * Whether a Docker CLI result failed because Docker could not discover a GPU vendor (the CDI
 * device-injection refusal: no CDI spec on this host, so `--gpus` cannot resolve). Read only
 * from the CLI's own output on this host, exactly like {@link dockerPermissionDenied}.
 */
export function dockerGpuDiscoveryFailed(
  result: Pick<DockerRunResult, "stdout" | "stderr">,
): boolean {
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return (
    text.includes("failed to discover gpu") ||
    text.includes("no known gpu vendor") ||
    text.includes("cdi")
  );
}

/** The `--name` a run-argument list carries, in either token form. */
function containerNameOf(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--name") return args[index + 1];
    if (arg !== undefined && arg.startsWith("--name=")) {
      const name = arg.slice("--name=".length);
      return name === "" ? undefined : name;
    }
  }
  return undefined;
}

/**
 * Drop generic `--gpus` tokens (separate or `=`-joined) from run arguments. Operator-declared
 * mechanics (`--device=…`, `--runtime=…`) are not generic and pass through untouched.
 */
function stripGenericGpuFlags(args: readonly string[]): { args: string[]; stripped: boolean } {
  const kept: string[] = [];
  let stripped = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--gpus") {
      stripped = true;
      index += 1;
      continue;
    }
    if (arg.startsWith("--gpus=")) {
      stripped = true;
      continue;
    }
    kept.push(arg);
  }
  return { args: kept, stripped };
}

/** Docker mechanics per vendor for a generic GPU request, as leading `docker run` tokens. */
const GPU_VENDOR_FLAGS: Record<Exclude<DockerGpuVendor, "unknown">, readonly string[]> = {
  nvidia: [
    "--runtime=nvidia",
    "-e",
    "NVIDIA_VISIBLE_DEVICES=all",
    "-e",
    "NVIDIA_DRIVER_CAPABILITIES=compute,utility",
  ],
  amd: ["--device=/dev/kfd", "--device=/dev/dri", "--group-add", "video", "--group-add", "render"],
  intel: ["--device=/dev/dri", "--group-add", "render", "--group-add", "video"],
  // The Ascend Docker Runtime path: the runtime (host default) binds the selected NPU devices
  // itself from the visible-devices env, so only the always-present manager nodes are passed
  // explicitly. A host without that runtime needs the manual device/mount mapping instead,
  // which stays available as verbatim profile GPU flags.
  ascend: [
    "--device=/dev/davinci_manager",
    "--device=/dev/devmm_svm",
    "--device=/dev/hisi_hdc",
    "-e",
    "ASCEND_VISIBLE_DEVICES=all",
  ],
};

/**
 * Whether a Docker CLI result failed because a `--group-add` group does not exist in the host
 * group file. Hosts vary (minimal images, declarative distros, rootless setups may have no
 * `render` entry); the wording is Docker's own and is read locally like the other refusals.
 */
export function dockerGroupMissing(result: Pick<DockerRunResult, "stdout" | "stderr">): boolean {
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return text.includes("unable to find group") || text.includes("matching entries in group file");
}

/**
 * Run arguments with every `--group-add` token removed (separate or `=`-joined), or
 * `undefined` when there were none to remove. Device passthrough is kept untouched: the
 * groups only widen in-container access for non-root workloads, and every engine container
 * here runs as root, so a launch Docker refuses over a missing group is still serviceable
 * without them.
 */
function stripGroupAddFlags(args: readonly string[]): string[] | undefined {
  const kept: string[] = [];
  let stripped = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--group-add") {
      stripped = true;
      index += 1;
      continue;
    }
    if (arg.startsWith("--group-add=")) {
      stripped = true;
      continue;
    }
    kept.push(arg);
  }
  return stripped ? kept : undefined;
}

/**
 * Run arguments with a generic `--gpus` request swapped for one vendor's mechanics, or
 * `undefined` when the arguments carry no generic request to swap (operator flags verbatim).
 * Unknown vendor resolves to the NVIDIA runtime path: that is the `--gpus` failure it answers.
 */
function gpuVendorArgs(args: readonly string[], vendor: DockerGpuVendor): string[] | undefined {
  const { args: strippedArgs, stripped } = stripGenericGpuFlags(args);
  if (!stripped) return undefined;
  const flags =
    vendor === "amd" || vendor === "intel" || vendor === "ascend"
      ? GPU_VENDOR_FLAGS[vendor]
      : GPU_VENDOR_FLAGS.nvidia;
  return [...flags, ...strippedArgs];
}

/**
 * The detected GPU vendor for launch mechanics: NVIDIA wins over AMD over Ascend over Intel
 * when several are enumerated (the generic `--gpus` request is overwhelmingly a discrete-
 * accelerator launch, and an Ascend NPU outranks an integrated Intel GPU), and `unknown` when
 * no hardware seam or device names a vendor.
 */
export async function detectDockerGpuVendor(deps: LocalAiDeps): Promise<DockerGpuVendor> {
  if (deps.hardware === undefined) return "unknown";
  let devices: readonly HardwareDevice[] | undefined;
  try {
    devices = (await deps.hardware())?.devices;
  } catch {
    return "unknown";
  }
  const vendors = new Set((devices ?? []).map((device) => dockerGpuVendorOf(device)));
  if (vendors.has("nvidia")) return "nvidia";
  if (vendors.has("amd")) return "amd";
  if (vendors.has("ascend")) return "ascend";
  if (vendors.has("intel")) return "intel";
  return "unknown";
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

/** Run a Docker command with install-scoped sudo when the Worker's socket access is refused. */
async function runInstallDockerWithPrivileges(
  deps: LocalAiDeps,
  runPrivileged: PrivilegedRunner,
  args: string[],
  options: DockerRunOptions,
): Promise<ProcessRunResult | undefined> {
  const resolved = resolveDeps(deps);
  const binary = resolved.dockerBinary ?? resolved.which("docker") ?? "docker";
  try {
    return await runPrivileged(binary, args, options);
  } catch {
    return undefined;
  }
}

/**
 * Make `images` present for a Docker-backed install, branching on how Docker answered:
 * permission-denied socket (probe and pull with install-scoped sudo without changing group
 * membership), Docker otherwise unreachable (install Docker itself through the privileged
 * runner, then pull normally), or Docker reachable (pull normally).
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
    if (runPrivileged === undefined) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
    // Prove Docker access before pulling so a rejected password reports a sudo failure.
    const probe = await runInstallDockerWithPrivileges(deps, runPrivileged, ["version"], {
      signal,
      timeoutMs: 120_000,
    });
    if (probe?.exitCode !== 0) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
    for (const image of images) {
      const pulled = await runInstallDockerWithPrivileges(deps, runPrivileged, ["pull", image], {
        signal,
        timeoutMs: 600_000,
      });
      if (pulled === undefined) throw new LocalAiError("LOCAL_AI_SUDO_REQUIRED");
      if (pulled.exitCode !== 0) {
        throw new LocalAiError("LOCAL_AI_DOWNLOAD_FAILED", dockerErrorDetail(pulled));
      }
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
      throw new LocalAiError(
        dockerFailureCode(result, "LOCAL_AI_DOWNLOAD_FAILED"),
        dockerErrorDetail(result),
      );
    }
  }
}

/**
 * Create the shared Docker runner over `deps`. The binary is `deps.dockerBinary` when set,
 * else resolved per call through `deps.which("docker")` (so a changing PATH or a stub `which`
 * is honored); resolution failure makes `available()` report `ok: false` and every other
 * operation throw `LOCAL_AI_ENGINE_UNAVAILABLE`. Nothing here installs or pulls anything
 * beyond the explicit `pullImage` a caller asks for. When the daemon socket refuses this
 * account and `deps.runPrivileged` is supplied, a permission-denied invocation retries once
 * through it (the Worker host's stored-credential seam); without the seam the refusal stands.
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

  function normalize(result: ProcessRunResult): DockerRunResult {
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.exitCode,
    };
  }

  /** One Docker invocation through the privileged seam; `undefined` when no seam can run it. */
  async function runElevated(
    args: string[],
    options?: DockerRunOptions,
  ): Promise<DockerRunResult | undefined> {
    const runner = resolved.runPrivileged;
    const binary = dockerBinary();
    if (runner === undefined || binary === null) return undefined;
    try {
      return normalize(await runner(binary, [...args], options));
    } catch {
      return undefined;
    }
  }

  /**
   * Run one invocation, retrying once through the privileged seam when the daemon socket refused
   * this account. `socketRefused` keeps the first attempt's refusal on record so availability can
   * keep naming sudo access even when the privileged retry also fails (a stored password that no
   * longer works must never read as plain "Docker unavailable").
   */
  async function runWithElevation(
    args: string[],
    options?: DockerRunOptions,
  ): Promise<{ result: DockerRunResult; socketRefused: boolean }> {
    const binary = dockerBinary();
    if (binary === null) throw new LocalAiError("LOCAL_AI_ENGINE_UNAVAILABLE");
    let result: DockerRunResult;
    try {
      result = normalize(await resolved.process.run(binary, [...args], options));
    } catch (error) {
      throw wrapProcessError(error);
    }
    if (result.exitCode === 0 || !dockerPermissionDenied(result)) {
      return { result, socketRefused: false };
    }
    const elevated = await runElevated(args, options);
    return { result: elevated ?? result, socketRefused: true };
  }

  async function run(args: string[], options?: DockerRunOptions): Promise<DockerRunResult> {
    return (await runWithElevation(args, options)).result;
  }

  async function available(signal?: AbortSignal): Promise<DockerAvailability> {
    if (dockerBinary() === null) return { ok: false };
    let outcome: { result: DockerRunResult; socketRefused: boolean };
    try {
      outcome = await runWithElevation(["version"], { signal });
    } catch {
      return { ok: false };
    }
    const result = outcome.result;
    const version = dockerVersionFromOutput(`${result.stdout}\n${result.stderr}`);
    if (result.exitCode !== 0) {
      const permissionDenied = outcome.socketRefused || dockerPermissionDenied(result);
      return {
        ok: false,
        ...(version !== undefined ? { version } : {}),
        ...(permissionDenied ? { permissionDenied } : {}),
      };
    }
    return version === undefined ? { ok: true } : { ok: true, version };
  }

  /**
   * Launch one container with vendor-aware GPU mechanics. A generic `--gpus` request is
   * rewritten up front for detected AMD/Intel/Ascend hardware (their stacks cannot honour it);
   * NVIDIA keeps `--gpus` primary and retries through the NVIDIA runtime only when Docker
   * refuses GPU discovery (no CDI spec). A same-name leftover from an earlier attempt is
   * removed before retrying, so a created-but-never-started container never blocks the
   * next launch. Operator-declared non-generic flags are never rewritten.
   */
  async function runContainer(
    args: string[],
    options?: DockerRunOptions,
  ): Promise<DockerRunResult> {
    const name = containerNameOf(args);
    const removeStale = async (): Promise<void> => {
      if (name === undefined) return;
      await run(["rm", "-f", name], options).catch(() => undefined);
    };
    let effectiveArgs = args;
    if (stripGenericGpuFlags(args).stripped) {
      const vendor = await detectDockerGpuVendor(resolved);
      if (vendor === "amd" || vendor === "intel" || vendor === "ascend") {
        effectiveArgs = gpuVendorArgs(args, vendor) ?? args;
      }
    }
    let launchedArgs = effectiveArgs;
    let result = await run(["run", ...launchedArgs], options);
    // A name conflict means a stale leftover from an earlier attempt owns the name: remove
    // it and retry the identical launch below (the wording is Docker's own, read locally).
    const nameTaken =
      result.exitCode !== 0 &&
      `${result.stdout}\n${result.stderr}`.toLowerCase().includes("already in use");
    if (name !== undefined && nameTaken) {
      await removeStale();
      result = await run(["run", ...effectiveArgs], options);
    }
    if (result.exitCode !== 0 && dockerGpuDiscoveryFailed(result)) {
      const fallback = gpuVendorArgs(launchedArgs, await detectDockerGpuVendor(resolved));
      if (fallback !== undefined) {
        await removeStale();
        launchedArgs = fallback;
        result = await run(["run", ...fallback], options);
      }
    }
    if (result.exitCode !== 0 && dockerGroupMissing(result)) {
      // The one deliberate exception to verbatim flags: Docker will never start this launch
      // while it names a group the host group file lacks, so retry without the additions.
      const withoutGroups = stripGroupAddFlags(launchedArgs);
      if (withoutGroups !== undefined) {
        await removeStale();
        result = await run(["run", ...withoutGroups], options);
      }
    }
    return result;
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
    runContainer,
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
