import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

import { readEnv } from "platform/env";
import {
  detectLegacySource,
  prepareLegacySource,
  requireIdleLegacySource,
  type RunLegacyFunction,
} from "../src/importer/legacy-source";

const targetSchema = z.enum(["host", "release", "aio"]);
type Target = z.infer<typeof targetSchema>;

const repo = resolve(import.meta.dir, "../../..");
const server = resolve(import.meta.dir, "..");
const shortTimeoutMs = 120_000;
const exportTimeoutMs = 2 * 60 * 60 * 1000;
const secretName = "RADIUM_CONVEX_SOURCE_ADMIN_KEY";
const sourceEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
  DO_NOT_TRACK: "1",
};

async function capture(
  command: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
) {
  const child = Bun.spawn(command, {
    ...options,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { output, code };
}

async function runDestination(command: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0)
    throw new Error(`Destination command failed (exit ${code}). See the output above.`);
}

function getSourceOrigin(raw: string): string {
  const url = URL.parse(raw);
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Set RADIUM_CONVEX_SOURCE_URL to the Convex deployment origin (HTTPS or loopback HTTP).",
    );
  }
  return url.origin;
}

async function requireStoppedTarget(compose: string[], services: string[], env: NodeJS.ProcessEnv) {
  const { output, code } = await capture(
    [...compose, "ps", "--all", "--format", "{{.State}}", ...services],
    {
      cwd: repo,
      env,
      timeout: shortTimeoutMs,
    },
  );
  if (code !== 0)
    throw new Error(
      "Cannot inspect the destination Compose project. Check its configuration and Docker access.",
    );
  const states = output.trim().split(/\s+/).filter(Boolean);
  if (states.some((state) => state !== "exited" && state !== "created")) {
    throw new Error(
      `Stop the destination application services (${services.join(", ")}) before cutover.`,
    );
  }
}

function parseTarget(args: string[]): Target | undefined {
  if (args.length === 0 || (args.length === 1 && args[0] === "--check")) return;
  const parsed = targetSchema.safeParse(args[1]);
  if (args.length !== 2 || args[0] !== "--apply" || !parsed.success) {
    throw new Error("Usage: bun run cutover:convex [--check | --apply host|release|aio]");
  }
  return parsed.data;
}

async function getLegacyCli() {
  const backendDir = process.env.RADIUM_CONVEX_BACKEND_DIR;
  if (!backendDir)
    throw new Error(
      "Set RADIUM_CONVEX_BACKEND_DIR to the installed pre-cutover packages/backend directory.",
    );
  const cwd = resolve(backendDir);
  try {
    const app = createRequire(join(cwd, "package.json"));
    const manifest = app.resolve("convex/package.json");
    const metadata = z.object({ version: z.literal("1.49.0") });
    const cli = join(dirname(manifest), "bin/main.js");
    if (
      metadata.safeParse(await Bun.file(manifest).json()).success &&
      (await Bun.file(cli).exists())
    ) {
      return { cwd, cli };
    }
  } catch {
    throw new Error(
      "Legacy Convex CLI is missing. Install the pinned dependencies in the pre-cutover checkout.",
    );
  }
  throw new Error(
    "Legacy Convex CLI version mismatch. Install the pinned dependencies in the pre-cutover checkout.",
  );
}

async function exportSource(cli: string[], cwd: string, artifacts: string, stage: string) {
  const archive = join(artifacts, `${stage}.zip`);
  const partial = join(artifacts, `${stage}.partial.zip`);
  console.log(`Downloading Convex ${stage} with stored files…`);
  const { code } = await capture([...cli, "--include-file-storage", "--path", partial], {
    cwd,
    env: sourceEnv,
    timeout: exportTimeoutMs,
  });
  const file = Bun.file(partial);
  if (code !== 0 || !(await file.exists()) || file.size === 0) {
    throw new Error(
      `Convex ${stage} failed. Check export permissions, disk space, and source health.`,
    );
  }
  await rename(partial, archive);
  return archive;
}

async function importIntoTarget(
  target: Target,
  archive: string,
  compose: string[],
  services: [string, ...string[]],
  env: NodeJS.ProcessEnv,
) {
  const strict = "--reject-unmapped-data";
  if (target === "host") {
    const importer = [process.execPath, "run", "import:convex", archive, strict];
    await runDestination([...importer, "--dry-run"], server, env);
    await runDestination([process.execPath, "run", "db:migrate"], server, env);
    await runDestination(importer, server, env);
    return;
  }
  await requireStoppedTarget(compose, services, env);
  const importer = [
    ...compose,
    "run",
    "--rm",
    "-T",
    "--no-deps",
    "-v",
    `${archive}:/import.zip:ro`,
    services[0],
    "import:convex",
    "/import.zip",
    strict,
  ];
  await runDestination([...importer, "--dry-run"], repo, env);
  if (target === "release") {
    await runDestination([...compose, "up", "-d", "--wait", "postgres", "valkey"], repo, env);
  }
  await runDestination(importer, repo, env);
}

async function cutover(args: string[]) {
  const target = parseTarget(args);
  const rawUrl = process.env.RADIUM_CONVEX_SOURCE_URL;
  const key = process.env[secretName];
  if (!rawUrl && !key && !target) {
    console.log("No legacy Convex source configured.");
    return;
  }
  if (!rawUrl || !key || !/^[^\s"'#\\]+$/.test(key)) {
    throw new Error(
      `Set RADIUM_CONVEX_SOURCE_URL and ${secretName} to the source deployment's origin and admin key.`,
    );
  }
  const origin = getSourceOrigin(rawUrl);
  const { cli, cwd } = await getLegacyCli();
  const destinationEnv = { ...process.env };
  delete destinationEnv[secretName];
  const compose = [
    "docker",
    "compose",
    "-f",
    target === "aio" ? "docker-compose-aio.yml" : "docker-compose.yml",
  ];
  const services: [string, ...string[]] =
    target === "aio" ? ["all-in-one"] : ["server", "web", "caddy"];
  const authDir = await mkdtemp(join(tmpdir(), "radium-convex-auth-"));
  const envFile = join(authDir, "source.env");
  const command = [process.execPath, "--no-env-file", cli];
  const selection = ["--env-file", envFile];

  try {
    await writeFile(
      envFile,
      `CONVEX_SELF_HOSTED_URL=${origin}\nCONVEX_SELF_HOSTED_ADMIN_KEY="${key}"\n`,
      { mode: 0o600, flag: "wx" },
    );
    const run: RunLegacyFunction = async (name, values, component) => {
      const options = component ? ["--component", component] : [];
      const { output, code } = await capture(
        [...command, "run", ...selection, ...options, name, JSON.stringify(values)],
        { cwd, env: sourceEnv, timeout: shortTimeoutMs },
      );
      if (code !== 0) {
        throw new Error(
          `Convex ${name} failed. Check the source URL, credentials, and deployed migration functions.`,
        );
      }
      // Successful void mutations have no stdout. Query callers validate the shape.
      try {
        return output.trim() ? JSON.parse(output) : null;
      } catch {
        throw new Error(`Convex ${name} did not return valid JSON.`);
      }
    };
    await detectLegacySource(run);
    console.log(`Detected a compatible legacy Radium deployment at ${origin}.`);
    if (!target) return;

    if (target === "host") readEnv(destinationEnv);
    else await requireStoppedTarget(compose, services, destinationEnv);
    await requireIdleLegacySource(run);
    const artifacts = await mkdtemp(
      join(resolve(process.env.RADIUM_CUTOVER_DIR ?? homedir()), "radium-cutover-"),
    );
    if (target !== "host" && artifacts.includes(":")) {
      throw new Error("Choose a RADIUM_CUTOVER_DIR without colons for a Compose cutover.");
    }
    console.log(`Cutover backup and export directory: ${artifacts}`);
    await exportSource([...command, "export", ...selection], cwd, artifacts, "source-backup");
    const freshSource = await detectLegacySource(run);
    await prepareLegacySource(run, freshSource);
    const archive = await exportSource(
      [...command, "export", ...selection],
      cwd,
      artifacts,
      "final-export",
    );
    await importIntoTarget(target, archive, compose, services, destinationEnv);
    console.log(
      "Cutover import complete. Start the destination and verify sign-in, decryption, and attachments before moving traffic.",
    );
  } finally {
    await rm(authDir, { recursive: true, force: true });
  }
}

try {
  await cutover(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Cutover failed.");
  process.exitCode = 1;
}
