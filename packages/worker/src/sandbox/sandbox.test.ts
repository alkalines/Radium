import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import { installFakeSbx } from "./fake-sbx.js";
import {
  parseSandboxVersion,
  resolveSandboxConfig,
  SandboxManager,
  sandboxReasonForExit,
} from "./manager.js";
import { createSandboxWriteApplier, SandboxBashExecutor } from "./native.js";

const execFileAsync = promisify(execFile);

async function fixture(version?: string) {
  const directory = await mkdtemp(join(tmpdir(), "radium-sandbox-test-"));
  const fake = await installFakeSbx(join(directory, "bin"), version ? { version } : {});
  const manager = new SandboxManager({
    binary: fake.binary,
    clientEnv: fake.clientEnv,
    workerId: "worker-1",
  });
  return { directory, fake, manager };
}

describe("sandbox manager with fake sbx", () => {
  it("probes version and rejects too-old sbx", async () => {
    const current = await fixture();
    await expect(current.manager.probe()).resolves.toEqual({
      available: true,
      version: "0.40.0",
    });
    const old = await fixture("v0.38.1");
    await expect(old.manager.probe()).resolves.toEqual({
      available: false,
      version: "0.38.1",
      reason: "sandbox_too_old",
    });
    expect(parseSandboxVersion("sbx version v0.41.2 (deadbeef)")).toEqual({
      version: "0.41.2",
      parts: [0, 41, 2],
    });
    expect(sandboxReasonForExit(127)).toBe("sandbox_command_missing");
    expect(sandboxReasonForExit(125)).toBe("sandbox_create_failed");
  });

  it("names sandboxes deterministically per Worker and only owns its own", () => {
    const manager = new SandboxManager({ workerId: "worker-1" });
    const name = manager.sandboxName("acp", "chat-1");
    expect(name).toMatch(/^radium-[0-9a-f]{8}-acp-[0-9a-f]{24}$/);
    expect(manager.sandboxName("acp", "chat-1")).toBe(name);
    expect(manager.isOwned(name)).toBe(true);
    const other = new SandboxManager({ workerId: "worker-2" });
    expect(other.isOwned(name)).toBe(false);
    expect(manager.isOwned("someone-elses-sandbox")).toBe(false);
  });

  it("creates once with kit, mount and network policy, then reuses", async () => {
    const { directory, fake, manager } = await fixture();
    const name = manager.sandboxName("acp", "chat-1");
    await manager.ensureSandbox({
      name,
      kit: "shell",
      mountPath: directory,
      networkHosts: ["api.example.com", "cdn.example.com"],
    });
    await manager.ensureSandbox({ name, kit: "shell", mountPath: directory });
    const sandboxes = await fake.sandboxes();
    expect(sandboxes[name]).toEqual({
      kit: "shell",
      mount: directory,
      mounts: [directory, `${directory}:/home/agent/workspace`],
      network: ["api.example.com", "cdn.example.com"],
    });
    const calls = await fake.calls();
    expect(calls.filter((call) => call.argv[0] === "create")).toHaveLength(1);
    expect(calls.some((call) => call.argv.includes("-t"))).toBe(false);
  });

  it("execs with explicit env only, never forwarding RADIUM_* values", async () => {
    const { directory, fake, manager } = await fixture();
    const name = manager.sandboxName("native", "session-1");
    await manager.ensureSandbox({ name, kit: "shell", mountPath: directory });
    const capture = await manager.runExecCapture({
      name,
      argv: ["sh", "-c", 'printf %s "$GOOD"'],
      env: { GOOD: "yes", RADIUM_SECRET_TOKEN: "leaked-value", OTHER: "also-ok" },
    });
    expect(capture.exitCode).toBe(0);
    expect(new TextDecoder().decode(capture.stdout)).toBe("yes");
    const execCall = (await fake.calls()).find(
      (call) => call.argv[0] === "exec" && call.argv.some((arg) => arg.startsWith("GOOD=")),
    );
    expect(execCall?.argv).toContain("GOOD=yes");
    expect(execCall?.argv.join(" ")).not.toContain("RADIUM_SECRET_TOKEN");
    expect(execCall?.argv.join(" ")).not.toContain("leaked-value");
    expect(execCall?.argv).toContain("-i");
    expect(execCall?.argv).not.toContain("-t");
  });

  it("reports a missing in-sandbox command as exit 127", async () => {
    const { directory, manager } = await fixture();
    const name = manager.sandboxName("native", "session-1");
    await manager.ensureSandbox({ name, kit: "shell", mountPath: directory });
    const capture = await manager.runExecCapture({
      name,
      argv: ["definitely-not-a-real-command-radium-test"],
    });
    expect(capture.exitCode).toBe(127);
  });

  it("sweeps only its own orphan sandboxes and leaves foreign ones", async () => {
    const { directory, fake, manager } = await fixture();
    const orphan = manager.sandboxName("probe", "orphan-1");
    await manager.ensureSandbox({ name: orphan, kit: "shell", mountPath: directory });
    const live = manager.sandboxName("acp", "live-1");
    await manager.ensureSandbox({ name: live, kit: "shell", mountPath: directory });
    await execFileAsync(fake.binary, ["create", "--name", "foreign-sandbox", "shell", directory], {
      env: fake.clientEnv,
    });
    const removed = await manager.sweepOrphans([live]);
    expect(removed).toEqual([orphan]);
    expect(Object.keys(await fake.sandboxes()).sort()).toEqual([live, "foreign-sandbox"].sort());
  });

  it("mounts the selection at the guest workspace path as an additional workspace", async () => {
    const { directory, fake } = await fixture();
    const guestWorkspace = join(directory, "agent-home", "workspace");
    const manager = new SandboxManager({
      binary: fake.binary,
      clientEnv: fake.clientEnv,
      workerId: "worker-1",
      guestWorkspacePath: guestWorkspace,
    });
    const mount = join(directory, "project");
    await mkdir(mount, { recursive: true });
    const name = manager.sandboxName("native", "dual-1");
    await manager.ensureSandbox({ name, kit: "shell", mountPath: mount });
    expect((await fake.sandboxes())[name]?.mounts).toEqual([mount, `${mount}:${guestWorkspace}`]);
    expect(manager.guestWorkspaceFor(name)).toBe(guestWorkspace);
    // Later execs advertise the guest workspace path as WORKSPACE_DIR.
    await manager.runExecCapture({ name, argv: ["sh", "-c", "true"] });
    const lastExec = (await fake.calls()).filter((call) => call.argv[0] === "exec").at(-1);
    expect(lastExec?.argv).toContain(`WORKSPACE_DIR=${guestWorkspace}`);
  });

  it("falls back to linking the guest workspace when sbx refuses the additional mount", async () => {
    const { directory, fake } = await fixture();
    const guestWorkspace = join(directory, "agent-home", "workspace");
    await mkdir(guestWorkspace, { recursive: true });
    const manager = new SandboxManager({
      binary: fake.binary,
      clientEnv: { ...fake.clientEnv, FAKE_SBX_FAIL_DUAL: "1", SANDBOX_NAME: "test-sandbox" },
      workerId: "worker-1",
      guestWorkspacePath: guestWorkspace,
    });
    const mount = join(directory, "project");
    await mkdir(mount, { recursive: true });
    await writeFile(join(mount, "hello.txt"), "via-link");
    const name = manager.sandboxName("native", "link-1");
    await manager.ensureSandbox({ name, kit: "shell", mountPath: mount });
    expect((await fake.sandboxes())[name]?.mounts).toEqual([mount]);
    const stat = await lstat(guestWorkspace);
    expect(stat.isSymbolicLink()).toBe(true);
    await expect(readFile(join(guestWorkspace, "hello.txt"), "utf8")).resolves.toBe("via-link");
    expect(manager.guestWorkspaceFor(name)).toBe(guestWorkspace);
  });

  it("leaves a non-empty guest workspace directory untouched on the fallback path", async () => {
    const { directory, fake } = await fixture();
    const guestWorkspace = join(directory, "agent-home", "workspace");
    await mkdir(guestWorkspace, { recursive: true });
    await writeFile(join(guestWorkspace, "keep.txt"), "keep");
    const manager = new SandboxManager({
      binary: fake.binary,
      clientEnv: { ...fake.clientEnv, FAKE_SBX_FAIL_DUAL: "1", SANDBOX_NAME: "test-sandbox" },
      workerId: "worker-1",
      guestWorkspacePath: guestWorkspace,
    });
    const mount = join(directory, "project");
    await mkdir(mount, { recursive: true });
    const name = manager.sandboxName("native", "link-2");
    await manager.ensureSandbox({ name, kit: "shell", mountPath: mount });
    const stat = await lstat(guestWorkspace);
    expect(stat.isSymbolicLink()).toBe(false);
    await expect(readFile(join(guestWorkspace, "keep.txt"), "utf8")).resolves.toBe("keep");
    expect(manager.guestWorkspaceFor(name)).toBeUndefined();
  });

  it("cron sweep removes native sandboxes idle past ten minutes, and only then", async () => {
    const { directory, fake } = await fixture();
    let now = 1_000_000;
    const manager = new SandboxManager({
      binary: fake.binary,
      clientEnv: fake.clientEnv,
      workerId: "worker-1",
      now: () => now,
    });
    const name = await manager.ensureNative("idle-1", {
      kit: "shell",
      mountPath: directory,
    });
    await manager.sweepIdle();
    expect(Object.keys(await fake.sandboxes())).toEqual([name]);
    now += 10 * 60_000 + 1;
    const swept = await manager.sweepIdle();
    expect(swept.native).toEqual([name]);
    expect(await fake.sandboxes()).toEqual({});
  });

  it("cron orphan retry waits for the startup sweep, then removes untracked owned sandboxes", async () => {
    const { directory, fake, manager } = await fixture();
    const orphan = manager.sandboxName("probe", "stale-1");
    await execFileAsync(fake.binary, ["create", "--name", orphan, "shell", directory], {
      env: fake.clientEnv,
    });
    await execFileAsync(fake.binary, ["create", "--name", "foreign-keep", "shell", directory], {
      env: fake.clientEnv,
    });
    await manager.sweepIdle();
    expect(Object.keys(await fake.sandboxes()).sort()).toEqual(["foreign-keep", orphan].sort());
    manager.markStartupSweepComplete();
    const swept = await manager.sweepIdle();
    expect(swept.orphans).toEqual([orphan]);
    expect(Object.keys(await fake.sandboxes())).toEqual(["foreign-keep"]);
  });

  it("periodic sweep starts, ticks, and stops cleanly", async () => {
    vi.useFakeTimers();
    try {
      const { fake } = await fixture();
      const manager = new SandboxManager({
        binary: fake.binary,
        clientEnv: fake.clientEnv,
        workerId: "worker-1",
        idleSweepIntervalMs: 10,
      });
      const spy = vi.spyOn(manager, "sweepIdle");
      manager.startIdleSweep();
      manager.startIdleSweep();
      await vi.advanceTimersByTimeAsync(35);
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
      manager.stopIdleSweep();
      const callsAtStop = spy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(100);
      expect(spy.mock.calls.length).toBe(callsAtStop);
      spy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults the native kit to the built-in shell and honors explicit emptiness", () => {
    expect(resolveSandboxConfig({})).toEqual({ kit: "shell", networkHosts: [] });
    expect(resolveSandboxConfig({ RADIUM_WORKER_SANDBOX_KIT: "  " }).kit).toBe("");
    expect(
      resolveSandboxConfig({ RADIUM_WORKER_SANDBOX_NETWORK: "a.example.com, b.example.com" })
        .networkHosts,
    ).toEqual(["a.example.com", "b.example.com"]);
  });
});

describe("native sandbox executors with fake sbx", () => {
  /**
   * Mirror the real guest layout on the host for the fake proxy: the guest workspace path is a
   * symlink to the project directory, so guest-prefixed writes and cwds land in the project.
   */
  async function nativeFixture() {
    const directory = await mkdtemp(join(tmpdir(), "radium-sandbox-test-"));
    const project = join(directory, "project");
    await mkdir(project, { recursive: true });
    const guestWorkspace = join(directory, "agent-home", "workspace");
    await mkdir(join(directory, "agent-home"), { recursive: true });
    await symlink(project, guestWorkspace, "dir");
    const fake = await installFakeSbx(join(directory, "bin"));
    const manager = new SandboxManager({
      binary: fake.binary,
      clientEnv: fake.clientEnv,
      workerId: "worker-1",
      guestWorkspacePath: guestWorkspace,
    });
    return { directory: project, guestWorkspace, fake, manager };
  }

  it("runs Bash statelessly in the sandbox with bounded output", async () => {
    const { directory, manager } = await nativeFixture();
    const bash = new SandboxBashExecutor(manager, { kit: "shell", networkHosts: [] });
    const first = JSON.parse(
      await bash.execute({
        directory,
        sessionId: "session-1",
        command: 'MARKER=kept; printf %s "$MARKER"',
        timeoutSeconds: 10,
      }),
    ) as { ok: boolean; output: string };
    expect(first.ok).toBe(true);
    expect(first.output).toContain("kept");
    const second = JSON.parse(
      await bash.execute({
        directory,
        sessionId: "session-1",
        command: 'printf %s "${MARKER:-unset}"',
        timeoutSeconds: 10,
      }),
    ) as { ok: boolean; output: string };
    expect(second.ok).toBe(true);
    expect(second.output).toContain("unset");
    await bash.close();
  });

  it("fails Bash with a fixed sandbox code when sbx is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-sandbox-test-"));
    const manager = new SandboxManager({ binary: join(directory, "no-sbx"), workerId: "worker-1" });
    const bash = new SandboxBashExecutor(manager, { kit: "shell", networkHosts: [] });
    const result = JSON.parse(
      await bash.execute({
        directory,
        sessionId: "session-1",
        command: "echo hi",
        timeoutSeconds: 10,
      }),
    ) as { ok: boolean; code?: string };
    expect(result.ok).toBe(false);
    expect(result.code).toBe("SANDBOX_UNAVAILABLE");
  });

  it("applies file writes through sbx exec helpers", async () => {
    const { directory, manager } = await nativeFixture();
    const applier = createSandboxWriteApplier(
      manager,
      { sessionId: "session-1", directory },
      { kit: "shell", networkHosts: [] },
    );
    const target = join(directory, "sub", "new.txt");
    await applier.apply({ op: "create", path: target, content: "written-in-guest" } as never);
    await expect(readFile(target, "utf8")).resolves.toBe("written-in-guest");
    await applier.apply({ op: "update", path: target, content: "second" } as never);
    await expect(readFile(target, "utf8")).resolves.toBe("second");
    await applier.apply({ op: "delete", path: target } as never);
    await expect(readFile(target, "utf8")).rejects.toThrow();
    await writeFile(join(directory, "source.txt"), "move-me");
    const moved = join(directory, "moved.txt");
    await applier.apply({
      op: "move",
      path: join(directory, "source.txt"),
      moveTo: moved,
    } as never);
    await expect(readFile(moved, "utf8")).resolves.toBe("move-me");
  });
});
