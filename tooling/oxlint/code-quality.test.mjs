import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("reports code quality issues and respects their exceptions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oxlint-code-quality-"));
  try {
    const fixture = join(directory, "probe.test.ts");
    await writeFile(
      fixture,
      `import { test } from "bun:test";

/** @deprecated Use currentName instead. */
export const oldName = "old";
export const ordinaryString = "/** @deprecated */";

export async function load(path: string) {
  await import(path);
  await import("./known");
  return import("./lazy");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

export type Concrete = ReturnType<typeof isRecord>;
export type Generic<Fn extends () => unknown> = ReturnType<Fn>;

test.only("probe", async () => {
  await Bun.sleep(1);
  const timer = setTimeout(() => {}, 1);
  const interval = globalThis.setInterval(() => {}, 1);
  if (timer !== undefined) clearTimeout(timer);
  if (interval) {
    clearInterval(interval);
    isRecord({});
  }
  const labels = new Map([["a", "Label A"]]);
  const members = new Set(["a", "b"]);
  const mutable = new Set(["a", "b"]);
  const iterated = new Set(["a", "b"]);
  mutable.add("c");
  return [labels.get("a"), members.has("a"), mutable.has("a"), [...iterated]];
});

export function withFakeTimer(setTimeout: (callback: () => void) => number) {
  return setTimeout(() => {});
}
`,
    );

    const root = resolve(import.meta.dir, "../..");
    const result = Bun.spawnSync(["bun", "run", "lint", fixture, "--format", "json"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const diagnostics = JSON.parse(result.stdout.toString()).diagnostics;
    const ruleCounts = {};
    for (const { code, severity } of diagnostics) {
      if (!code.startsWith("code-quality(") && code !== "eslint(no-restricted-properties)")
        continue;
      const key = `${severity}: ${code}`;
      ruleCounts[key] = (ruleCounts[key] ?? 0) + 1;
    }

    expect(result.exitCode).toBe(1);
    expect(ruleCounts).toEqual({
      "error: eslint(no-restricted-properties)": 1,
      "warning: code-quality(no-deprecated-leftovers)": 1,
      "warning: code-quality(no-local-is-record)": 1,
      "warning: code-quality(no-real-timers-in-tests)": 3,
      "warning: code-quality(no-redundant-timer-guard)": 1,
      "warning: code-quality(prefer-named-return-types)": 1,
      "warning: code-quality(prefer-record-for-static-lookups)": 2,
      "warning: code-quality(prefer-static-imports)": 1,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("flags forbidden cross-domain imports under packages/server/src", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oxlint-cross-domain-"));
  try {
    const src = join(directory, "packages/server/src");
    for (const domain of ["workspaces", "gateway", "e2ee", "trpc"]) {
      await mkdir(join(src, domain), { recursive: true });
    }
    await writeFile(
      join(src, "workspaces/probe.ts"),
      `import { c } from "../gateway/credentials";
import { s } from "../secrets/store";
import type { Database } from "../ports/types";
import type { Capture } from "../telemetry/capture";
import { d } from "../db/schema/workspaces";
import { local } from "./local";
export const probe = [c, s, d, local];
export type Probe = Database | Capture;
export * from "../telemetry/gc";
`,
    );
    await writeFile(
      join(src, "gateway/ok.ts"),
      `import { s } from "../secrets/store";
import { w } from "../workspaces/access";
export const ok = [s, w];
`,
    );
    await writeFile(
      join(src, "e2ee/router.ts"),
      `import { k } from "../workers/keys";
export const router = k;
`,
    );
    await writeFile(
      join(src, "trpc/router.ts"),
      `import { a } from "../acp/router";
export const app = a;
`,
    );

    const root = resolve(import.meta.dir, "../..");
    const result = Bun.spawnSync(["bun", "run", "lint", src, "--format", "json"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const hits = JSON.parse(result.stdout.toString()).diagnostics.filter(
      ({ code }) => code === "code-quality(no-cross-domain-imports)",
    );

    expect(result.exitCode).toBe(1);
    expect(hits).toHaveLength(3);
    expect(hits.map(({ filename }) => filename.split("/src/")[1]).sort()).toEqual([
      "e2ee/router.ts",
      "workspaces/probe.ts",
      "workspaces/probe.ts",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
