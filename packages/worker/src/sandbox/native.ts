import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { readGuestSkill, readGuestInstructions } from "../skills/guest";
import {
  WORKER_BASH_OUTPUT_BYTES,
  WORKER_BASH_TIMEOUT_SECONDS,
  validWorkerBashRequest,
  type WorkerBashRequest,
  type WorkerEditRequest,
  type SkillReadOperation,
} from "contracts/worker/tasks";
import { BoundedOutput, cleanTerminalOutput, resultJson } from "../bash/service.js";
import { WorkerDirectoryEdits } from "../edit/directories.js";
import type { EditWriteApplier } from "../edit/service.js";
import {
  SandboxError,
  sandboxErrorForExit,
  type SandboxManager,
  type SandboxWorkerConfig,
} from "./manager.js";

/** Timeout for one in-sandbox file-write helper (content rides stdin; writers are fast). */
const WRITE_HELPER_TIMEOUT_MS = 30_000;

/**
 * The `sh -c` helper performing one staged write inside the sandbox: the target path rides argv
 * as `$1` (never interpolated into the script), content rides stdin, parents are created first,
 * and create/move destinations use noclobber (`set -C`) so a racing file cannot be overwritten.
 * A move with content stages into a temp sibling of the destination, verifies the staged byte
 * count against the expected length (`$3`) before linking it into place exclusively, and only
 * then removes the source — a truncated or failed write cleans up its temp and keeps the source.
 */
export function sandboxWriteHelper(request: {
  op: string;
  path: string;
  moveTo?: string;
  content?: string;
}): { argv: string[]; stdin: string } {
  const content = request.content ?? "";
  switch (request.op) {
    case "create":
      return {
        argv: [
          "sh",
          "-c",
          'mkdir -p "$(dirname -- "$1")" && set -C && cat > "$1"',
          "sh",
          request.path,
        ],
        stdin: content,
      };
    case "delete":
      return { argv: ["sh", "-c", 'rm -f -- "$1"', "sh", request.path], stdin: "" };
    case "move":
      if (request.content !== undefined) {
        return {
          argv: [
            "sh",
            "-c",
            'tmp="$2.sbx-tmp-$$"; trap \'rm -f -- "$tmp"\' 0; trap "exit 1" HUP INT TERM; ' +
              'mkdir -p "$(dirname -- "$2")" || exit 1; set -C; cat > "$tmp" || exit 1; set +C; ' +
              'bytes=$(cat "$tmp" | wc -c) || exit 1; [ "$bytes" -eq "$3" ] || exit 1; ' +
              '[ ! -e "$2" ] && [ ! -L "$2" ] || exit 1; ln -- "$tmp" "$2" || exit 1; ' +
              'rm -f -- "$tmp" || { rm -f -- "$2"; exit 1; }; rm -- "$1" || { rm -f -- "$2"; exit 1; }',
            "sh",
            request.path,
            request.moveTo!,
            String(Buffer.byteLength(content, "utf8")),
          ],
          stdin: content,
        };
      }
      return {
        argv: [
          "sh",
          "-c",
          'mkdir -p "$(dirname -- "$2")" && mv -- "$1" "$2"',
          "sh",
          request.path,
          request.moveTo!,
        ],
        stdin: "",
      };
    default:
      return {
        argv: ["sh", "-c", 'mkdir -p "$(dirname -- "$1")" && cat > "$1"', "sh", request.path],
        stdin: content,
      };
  }
}

/**
 * Build the write applier for one native sandbox session: every mutation is ensured into the
 * session sandbox (lazy create on first write) and delegated to an `sbx exec -i` helper.
 */
export function createSandboxWriteApplier(
  manager: SandboxManager,
  info: { sessionId: string; directory: string },
  config: SandboxWorkerConfig,
): EditWriteApplier {
  return {
    async apply(request) {
      const name = await manager.ensureNative(info.sessionId, {
        kit: config.kit,
        mountPath: info.directory,
        networkHosts: config.networkHosts,
      });
      const helper = sandboxWriteHelper(
        guestWriteRequest(request, info.directory, manager.guestWorkspaceFor(name)),
      );
      const result = await manager.runExecCapture({
        name,
        argv: helper.argv,
        stdin: helper.stdin,
        timeoutMs: WRITE_HELPER_TIMEOUT_MS,
        maxOutputBytes: 4096,
      });
      if (result.timedOut) {
        manager.markNativeDirty(info.sessionId);
        throw new SandboxError("sandbox_create_failed");
      }
      if (result.exitCode !== 0) {
        if (result.exitCode === 125) manager.markNativeDirty(info.sessionId);
        throw sandboxErrorForExit(result.exitCode);
      }
      manager.touchNative(info.sessionId);
    },
  };
}

/**
 * Rewrite a validated host write path under the guest workspace prefix when the sandbox uses
 * one: the selection's directory is the host source, the guest workspace is its destination,
 * and both name the same files through the mount. Host calls (no guest workspace) pass through.
 */
export function guestWriteRequest(
  request: { op: string; path: string; moveTo?: string; content?: string },
  directory: string,
  guestWorkspace: string | undefined,
): { op: string; path: string; moveTo?: string; content?: string } {
  if (!guestWorkspace) return request;
  const translate = (value: string) => {
    if (value === directory) return guestWorkspace;
    if (value.startsWith(`${directory}/`))
      return `${guestWorkspace}${value.slice(directory.length)}`;
    return value;
  };
  return {
    ...request,
    path: translate(request.path),
    ...(request.moveTo !== undefined ? { moveTo: translate(request.moveTo) } : {}),
  };
}

/** Minimal structural shape of the edit executor the sandbox executor delegates reads/previews to. */
export interface SandboxEditHost {
  execute(request: WorkerEditRequest): Promise<string>;
  close(): Promise<void>;
}

/**
 * Sandbox-target edit executor: reads and previews keep the host service's computation over the
 * shared mount (they write nothing), while apply writes delegate into the guest through the
 * applier seam. One internal directory-edits instance owns preview→apply identity per session.
 */
export class SandboxEditExecutor {
  private closed = false;
  private readonly host: SandboxEditHost;

  constructor(
    private readonly manager: SandboxManager,
    private readonly config: SandboxWorkerConfig,
    host?: SandboxEditHost,
  ) {
    this.host =
      host ?? new WorkerDirectoryEdits((info) => createSandboxWriteApplier(manager, info, config));
  }

  private async projectTarget(sessionId: string, directory: string) {
    if (this.closed) throw new Error("SERVICE_CLOSED");
    const mountPath = await realpath(directory);
    const name = await this.manager.ensureNative(sessionId, {
      kit: this.config.kit,
      mountPath,
      networkHosts: this.config.networkHosts,
    });
    return { name, cwd: this.manager.guestWorkspaceFor(name) ?? mountPath };
  }

  async readSkill(sessionId: string, directory: string, operation: SkillReadOperation) {
    const { name, cwd } = await this.projectTarget(sessionId, directory);
    return readGuestSkill(this.manager, name, cwd, operation);
  }

  async readInstructions(sessionId: string, directory: string, path: string) {
    const { name, cwd } = await this.projectTarget(sessionId, directory);
    return readGuestInstructions(this.manager, name, cwd, path);
  }

  async execute(request: WorkerEditRequest): Promise<string> {
    if (this.closed) return JSON.stringify({ ok: false, code: "SERVICE_CLOSED" });
    await this.manager.sweepNativeIdle().catch(() => undefined);
    const output = await this.host.execute(request);
    // A host-flip task for this session removes its sandbox (handled by tasks dispatch, which
    // calls `hostTarget`), every other sandbox-target call refreshes the idle clock here.
    if (request.action.kind === "apply" && isOk(output))
      this.manager.touchNative(request.sessionId);
    return output;
  }

  /** A host-target task ran for this session: drop its sandbox (backend flip). */
  async hostTarget(sessionId: string): Promise<void> {
    await this.manager.removeNative(sessionId).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.manager.sweepNativeIdle().catch(() => undefined);
    for (const name of this.manager.liveNativeNames()) {
      await this.manager.removeSandbox(name).catch(() => undefined);
    }
    await this.host.close();
  }
}

function isOk(output: string): boolean {
  try {
    const parsed: unknown = JSON.parse(output);
    return typeof parsed === "object" && parsed !== null && "ok" in parsed && parsed.ok === true;
  } catch {
    return false;
  }
}

/**
 * Sandbox-target Bash executor: stateless per call through `sbx exec -i -w <directory> … sh -c`,
 * preserving exit status and the host executor's bounded result shape. No host env is forwarded
 * into the guest; cwd resets to the session directory every call, and shell variables never
 * persist between calls. On timeout the sandbox is marked dirty (recreated on next use).
 */
export class SandboxBashExecutor {
  private closed = false;
  private active: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly manager: SandboxManager,
    private readonly config: SandboxWorkerConfig,
  ) {}

  execute(request: WorkerBashRequest): Promise<string> {
    const run = this.active.then(() => this.executeSerial(request));
    this.active = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async executeSerial(request: WorkerBashRequest): Promise<string> {
    if (this.closed) return failure("SERVICE_CLOSED");
    let valid = false;
    try {
      valid = !!request && typeof request === "object" && validWorkerBashRequest(request);
    } catch {
      valid = false;
    }
    if (!valid) return failure("INVALID_REQUEST");

    let directory: string;
    try {
      if (!isAbsolute(request.directory)) return failure("DIRECTORY_INVALID");
      directory = await realpath(request.directory);
      if (!(await stat(directory)).isDirectory()) return failure("DIRECTORY_INVALID");
    } catch {
      return failure("DIRECTORY_INVALID");
    }
    if (this.closed) return failure("SERVICE_CLOSED");
    await this.manager.sweepNativeIdle().catch(() => undefined);

    let name: string;
    try {
      name = await this.manager.ensureNative(request.sessionId, {
        kit: this.config.kit,
        mountPath: directory,
        networkHosts: this.config.networkHosts,
      });
    } catch (error) {
      return failure(error instanceof SandboxError ? error.code : "SANDBOX_CREATE_FAILED");
    }

    const timeoutMs = Math.min(request.timeoutSeconds, WORKER_BASH_TIMEOUT_SECONDS) * 1000;
    let capture;
    try {
      capture = await this.manager.runExecCapture({
        name,
        argv: ["sh", "-c", request.command],
        // The guest workspace is the canonical in-sandbox working directory (the selection's
        // directory is the host source mounted there); fall back to the host path through the
        // primary mount when no guest workspace is usable.
        cwd: this.manager.guestWorkspaceFor(name) ?? directory,
        timeoutMs,
        maxOutputBytes: WORKER_BASH_OUTPUT_BYTES,
      });
    } catch (error) {
      this.manager.markNativeDirty(request.sessionId);
      return failure(error instanceof SandboxError ? error.code : "SANDBOX_UNAVAILABLE");
    }

    const output = new BoundedOutput();
    output.append(new TextDecoder().decode(capture.stdout));
    output.append(new TextDecoder().decode(capture.stderr));

    if (capture.timedOut) {
      this.manager.markNativeDirty(request.sessionId);
      return resultJson({
        ok: false,
        code: "COMMAND_TIMEOUT",
        exitCode: null,
        timedOut: true,
        output: cleanTerminalOutput(output.text()),
        truncated: output.truncated || capture.truncated,
      });
    }
    if (capture.exitCode === 125) {
      this.manager.markNativeDirty(request.sessionId);
      return failure("SANDBOX_CREATE_FAILED");
    }
    if (capture.exitCode === 127) return failure("SANDBOX_COMMAND_MISSING");

    const exitCode = capture.exitCode;
    const code =
      exitCode === null ? "EXIT_CODE_UNAVAILABLE" : exitCode !== 0 ? "COMMAND_FAILED" : undefined;
    this.manager.touchNative(request.sessionId);
    return resultJson({
      ok: code === undefined,
      ...(code === undefined ? {} : { code }),
      exitCode,
      timedOut: false,
      output: output.text(),
      truncated: output.truncated || capture.truncated,
    });
  }

  /** A host-target task ran for this session: drop its sandbox (backend flip). */
  async hostTarget(sessionId: string): Promise<void> {
    await this.manager.removeNative(sessionId).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.active.catch(() => undefined);
    await this.manager.sweepNativeIdle().catch(() => undefined);
    for (const name of this.manager.liveNativeNames()) {
      await this.manager.removeSandbox(name).catch(() => undefined);
    }
  }
}

function failure(code: string): string {
  return resultJson({
    ok: false,
    code,
    exitCode: null,
    timedOut: false,
    output: "",
    truncated: false,
  });
}

/** Parent directory of an absolute guest path (the write helpers create it in-sandbox). */
export function sandboxParentDirectory(path: string): string {
  return dirname(path);
}
