import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/*
 * A fake `sbx` executable for Worker tests: records every invocation's argv (and, for `exec`, the
 * proxied stdin byte count) as JSON lines, keeps create/ls/rm/policy state in a JSON file, and
 * proxies `exec` to the real host command (the scripted ACP agent, `sh` helpers) with the
 * recorded `-e` entries applied. It proves our argv and lifecycle, never Docker's isolation.
 */

const SCRIPT = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_SBX_STATE;
const log = process.env.FAKE_SBX_LOG;
function record(entry) {
  if (log) appendFileSync(log, JSON.stringify(entry) + "\\n");
}
function load() {
  if (!dir) return {};
  try { return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")); } catch { return {}; }
}
function save(state) {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
}
const argv = process.argv.slice(2);
const [cmd, ...rest] = argv;
if (cmd === "version") {
  record({ argv });
  process.stdout.write("sbx version " + (process.env.FAKE_SBX_VERSION || "v0.40.0") + " (fake)\\n");
  process.exit(0);
}
const state = load();
if (cmd === "create") {
  record({ argv });
  const name = rest[rest.indexOf("--name") + 1];
  const kit = rest[rest.indexOf("--name") + 2];
  const mounts = rest.slice(rest.indexOf("--name") + 3);
  const mount = mounts[0];
  if (process.env.FAKE_SBX_FAIL_DUAL && mounts.length > 1) { process.stderr.write("dual mount refused\\n"); process.exit(1); }
  if (state[name]) { process.stderr.write("exists\\n"); process.exit(1); }
  state[name] = { kit, mount, mounts, network: [] };
  save(state);
  process.exit(0);
}
if (cmd === "ls") {
  record({ argv });
  process.stdout.write(Object.keys(state).join("\\n") + (Object.keys(state).length ? "\\n" : ""));
  process.exit(0);
}
if (cmd === "rm") {
  record({ argv });
  const name = rest[rest.length - 1];
  delete state[name];
  save(state);
  process.exit(0);
}
if (cmd === "policy") {
  record({ argv });
  const name = rest[rest.indexOf("--sandbox") + 1];
  const hosts = rest[rest.length - 1];
  if (!state[name]) process.exit(125);
  state[name].network = hosts.split(",").filter(Boolean);
  save(state);
  process.exit(0);
}
if (cmd === "exec") {
  let cwd;
  const env = { ...process.env };
  const flags = [];
  let i = 0;
  for (; i < rest.length; i++) {
    const a = rest[i];
    if (a === "-i") { flags.push(a); continue; }
    if (a === "-w") { cwd = rest[++i]; continue; }
    if (a === "-e") {
      const kv = rest[++i];
      const eq = kv.indexOf("=");
      env[kv.slice(0, eq)] = kv.slice(eq + 1);
      continue;
    }
    break;
  }
  const name = rest[i];
  const inner = rest.slice(i + 1);
  if (!name || !state[name]) { record({ argv, missing: name }); process.exit(125); }
  let stdinBytes = 0;
  const child = spawn(inner[0], inner.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  child.on("error", () => {
    record({ argv, stdinBytes, exit: 127 });
    process.exit(127);
  });
  process.stdin.on("data", (chunk) => { stdinBytes += chunk.length; child.stdin.write(chunk); });
  process.stdin.on("end", () => child.stdin.end());
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  child.on("close", (code, signal) => {
    record({ argv, stdinBytes, exit: code, signal });
    process.exit(code ?? 1);
  });
} else {
  record({ argv });
  process.stderr.write("unknown fake sbx command\\n");
  process.exit(1);
}
`;

export interface FakeSbx {
  binary: string;
  stateDirectory: string;
  logPath: string;
  /** Environment entries the manager's host-side `sbx` client must receive. */
  clientEnv: Record<string, string>;
  /** Recorded invocations parsed from the JSON-lines log. */
  calls(): Promise<
    { argv: string[]; stdinBytes?: number; exit?: number | null; missing?: string }[]
  >;
  /** Sandbox state (`{name, kit, mount, mounts, network}` per name) as the fake recorded it. */
  sandboxes(): Promise<
    Record<string, { kit: string; mount: string; mounts: string[]; network: string[] }>
  >;
}

/** Install the fake `sbx` executable under `directory` and return its harness handles. */
export async function installFakeSbx(
  directory: string,
  options: { version?: string } = {},
): Promise<FakeSbx> {
  await mkdir(directory, { recursive: true });
  const binary = join(directory, "sbx");
  await writeFile(binary, SCRIPT);
  await chmod(binary, 0o755);
  const stateDirectory = join(directory, "state");
  await mkdir(stateDirectory, { recursive: true });
  const logPath = join(directory, "calls.jsonl");
  await writeFile(logPath, "");
  const clientEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    FAKE_SBX_STATE: stateDirectory,
    FAKE_SBX_LOG: logPath,
    ...(options.version ? { FAKE_SBX_VERSION: options.version } : {}),
  };
  return {
    binary,
    stateDirectory,
    logPath,
    clientEnv,
    async calls() {
      const text = await readFile(logPath, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Awaited<ReturnType<FakeSbx["calls"]>>[number]);
    },
    async sandboxes() {
      try {
        return JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"));
      } catch {
        return {};
      }
    },
  };
}

/** Re-export for tests that copy the script beside their own fixtures. */
export { copyFile };
