import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

import type { LocalAiDeps, OwnedChild, ProcessRunner } from "./types.js";

/** Default argv-array process runner over `node:child_process`; never a shell string. */
export const defaultProcessRunner: ProcessRunner = {
  run(file, args, options) {
    const { promise, resolve, reject } = Promise.withResolvers<{
      stdout: string;
      stderr: string;
      exitCode: number;
    }>();
    execFile(
      file,
      args,
      {
        signal: options?.signal,
        timeout: options?.timeoutMs ?? 120_000,
        env: options?.env ? { ...process.env, ...options.env } : process.env,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (error && typeof code !== "number") {
          reject(error);
          return;
        }
        resolve({
          stdout: String(stdout),
          stderr: String(stderr),
          exitCode: typeof code === "number" ? code : 0,
        });
      },
    );
    return promise;
  },
};

/** Default owned-child spawner: registered at spawn time so shutdown always owns the child. */
export function defaultSpawnOwned(
  file: string,
  args: string[],
  options?: { env?: Record<string, string>; signal?: AbortSignal },
): OwnedChild {
  const child = spawn(file, args, {
    env: options?.env ? { ...process.env, ...options.env } : process.env,
    stdio: "ignore",
    signal: options?.signal,
  });
  const exitListeners = new Set<() => void>();
  child.on("exit", () => {
    for (const listener of exitListeners) listener();
    exitListeners.clear();
  });
  return {
    pid: child.pid,
    onExit(listener) {
      exitListeners.add(listener);
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      killTimer.unref();
      const exited = Promise.withResolvers<void>();
      if (child.exitCode !== null || child.signalCode !== null) {
        exited.resolve();
      } else {
        child.once("exit", () => exited.resolve());
      }
      await exited.promise;
      clearTimeout(killTimer);
    },
  };
}

/** Default PATH lookup without Bun globals (the Worker unit suite runs under Node/Vitest). */
export function defaultWhich(name: string): string | null {
  if (name.includes("/") || name.includes("\\")) {
    try {
      accessSync(name, constants.X_OK);
      return name;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep searching the rest of PATH.
    }
  }
  return null;
}

/** Fill every injectable dependency with its host default, preserving what the caller supplied. */
export function resolveDeps(
  deps: LocalAiDeps,
): Required<Pick<LocalAiDeps, "fetch" | "process" | "spawnOwned" | "which" | "now">> & LocalAiDeps {
  return {
    ...deps,
    fetch: deps.fetch ?? fetch,
    process: deps.process ?? defaultProcessRunner,
    spawnOwned: deps.spawnOwned ?? defaultSpawnOwned,
    which: deps.which ?? defaultWhich,
    now: deps.now ?? Date.now,
    env: deps.env ?? process.env,
  };
}
