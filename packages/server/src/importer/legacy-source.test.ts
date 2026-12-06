import { expect, test } from "bun:test";

import {
  detectLegacySource,
  prepareLegacySource,
  requireIdleLegacySource,
  type RunLegacyFunction,
} from "./legacy-source";

const cleanPage = { checked: 1, isDone: true, pageClean: true, continueCursor: "", issues: {} };

function sourceFixture(options: {
  cutoverComplete?: boolean;
  brokenPage?: boolean;
  migrationFailed?: boolean;
  pending?: boolean;
}) {
  const runners: string[] = [];
  const cursorReads: unknown[] = [];
  const run: RunLegacyFunction = async (name, args) => {
    if (name === "lib:getStatus") {
      const names = args.names;
      if (!Array.isArray(names)) throw new Error("Expected a list of migration names.");
      let state = options.pending && !runners.length ? "unknown" : "success";
      if (options.migrationFailed) state = runners.length ? "failed" : "unknown";
      return names.map((name: unknown) => ({
        name,
        isDone: state === "success",
        state,
      }));
    }
    if (name === "e2ee_migration:status") {
      return { state: { frozen: false, cutoverComplete: options.cutoverComplete ?? false } };
    }
    if (name === "migrations:verifyChats") {
      const { cursor } = args.paginationOpts as { cursor: string | null };
      cursorReads.push(cursor);
      if (!cursor) return { ...cleanPage, isDone: false, continueCursor: "next-page" };
      if (options.brokenPage)
        return { ...cleanPage, pageClean: false, issues: { chat_unowned: 1 } };
    }
    if (name.startsWith("migrations:verify")) return cleanPage;
    runners.push(name);
    return null;
  };
  return { run, runners, cursorReads };
}

test("a frozen legacy source refuses cutover during the read-only probe", async () => {
  const run: RunLegacyFunction = async (name) => {
    if (name !== "e2ee_migration:status") throw new Error("Unexpected call after frozen status.");
    return { state: { frozen: true } };
  };
  await expect(detectLegacySource(run)).rejects.toThrow("E2EE migration is frozen");
});

test("a malformed probe cannot identify a legacy Radium deployment", async () => {
  await expect(detectLegacySource(async () => ({ version: "legacy" }))).rejects.toThrow(
    "not a compatible legacy Radium deployment",
  );
});

test("ownership verification cannot succeed on a clean first page alone", async () => {
  const { run, cursorReads } = sourceFixture({ brokenPage: true });
  const source = await detectLegacySource(run);
  await expect(prepareLegacySource(run, source)).rejects.toThrow("chat_unowned");
  expect(cursorReads).toEqual([null, "next-page"]);
});

test("a failed migration prevents further source operations", async () => {
  const { run, runners, cursorReads } = sourceFixture({ migrationFailed: true });
  const source = await detectLegacySource(run);
  await expect(prepareLegacySource(run, source)).rejects.toThrow("failed or was canceled");
  expect(runners).toEqual(["migrations:runAll"]);
  expect(cursorReads).toEqual([]);
});

test("a running legacy migration blocks a new cutover", async () => {
  const run: RunLegacyFunction = async (_name, args) => {
    const names = args.names;
    if (!Array.isArray(names)) throw new Error("Expected a list of migration names.");
    return names.map((name: unknown) => ({ name, isDone: false, state: "inProgress" }));
  };
  await expect(requireIdleLegacySource(run)).rejects.toThrow("already running");
});

test("an encrypted source is verified without rerunning plaintext-only backfills", async () => {
  const { run, runners, cursorReads } = sourceFixture({ cutoverComplete: true, pending: true });
  const source = await detectLegacySource(run);
  await prepareLegacySource(run, source);
  expect(runners).toEqual(["migrations:runCredentialLimits"]);
  expect(cursorReads).toEqual([null, "next-page"]);
});
