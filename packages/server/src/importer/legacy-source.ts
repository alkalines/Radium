import { z } from "zod";

/** Invokes a deployed function with the operator's explicit legacy source credentials. */
export type RunLegacyFunction = (
  name: string,
  args: Record<string, unknown>,
  component?: string,
) => Promise<unknown>;
export type LegacySource = { cutoverComplete: boolean };

const ownershipSteps = [
  "workspacesFromBalances",
  "workspacesFromSettings",
  "mcpServersToWorkspaces",
  "workspaceConfigurations",
  "workspaceCredentials",
  "apiKeysFromKeys",
  "chatroomSettingsToWorkspaces",
  "chatsToWorkspaces",
  "completionsToWorkspaces",
  "tracesToWorkspaces",
  "spansToWorkspaces",
];

const ownershipChecks = [
  "verifyBalances",
  "verifyWorkspaces",
  "verifyWorkspaceConfigurations",
  "verifyWorkspaceCredentials",
  "verifyProviderConfigurations",
  "verifyKeys",
  "verifyApiKeys",
  "verifyWorkspaceSettings",
  "verifyProviderSecrets",
  "verifyMcpServers",
  "verifyChatroomSettings",
  "verifyChats",
  "verifyCompletions",
  "verifyTraces",
  "verifySpans",
  "verifyTelemetryPayloads",
];

const encryptionStatus = z.object({
  state: z.object({ frozen: z.boolean(), cutoverComplete: z.boolean().default(false) }).nullable(),
});
const migrationStatuses = z.array(
  z.object({
    name: z.string(),
    isDone: z.boolean(),
    state: z.enum(["success", "failed", "canceled", "inProgress", "unknown"]),
    error: z.string().optional(),
  }),
);
const verificationPage = z.object({
  checked: z.number().int().nonnegative(),
  isDone: z.boolean(),
  pageClean: z.boolean(),
  continueCursor: z.string(),
  issues: z.record(z.string().regex(/^[A-Za-z0-9_]+$/), z.number().int().positive()),
});
const migrationTimeoutMs = 60 * 60 * 1000;

async function readMigrationStatuses(run: RunLegacyFunction, steps: string[]) {
  const names = steps.map((step) => `migrations:${step}`);
  const result = migrationStatuses.safeParse(await run("lib:getStatus", { names }, "migrations"));
  if (
    !result.success ||
    result.data.length !== names.length ||
    names.some((name) => !result.data.some((status) => status.name === name))
  ) {
    throw new Error("Legacy Convex migrations returned an unexpected status response.");
  }
  return result.data;
}

async function runMigration(
  run: RunLegacyFunction,
  runner: string,
  steps: string[],
): Promise<void> {
  const previous = await readMigrationStatuses(run, steps);
  if (previous.every((status) => status.isDone && !status.error)) return;

  console.log(`Running legacy Convex ${runner}…`);
  await run(`migrations:${runner}`, {});
  const deadline = Date.now() + migrationTimeoutMs;
  do {
    const statuses = await readMigrationStatuses(run, steps);
    const failed = statuses.find(
      (status) => status.error || status.state === "failed" || status.state === "canceled",
    );
    if (failed) {
      throw new Error(`Source migration ${failed.name} failed or was canceled. Check Convex logs.`);
    }
    if (statuses.every((status) => status.isDone)) return;
    await Bun.sleep(2000);
  } while (Date.now() < deadline);
  throw new Error(`Source migration ${runner} did not finish within an hour. Check Convex status.`);
}

async function readVerificationPage(run: RunLegacyFunction, check: string, cursor: string | null) {
  const page = verificationPage.safeParse(
    await run(`migrations:${check}`, {
      paginationOpts: { numItems: check === "verifyProviderSecrets" ? 1 : 100, cursor },
    }),
  );
  if (!page.success) throw new Error(`Source verification ${check} returned an unexpected page.`);
  return page.data;
}

/** Authenticates the configured source using Radium-specific read-only probes. */
export async function detectLegacySource(run: RunLegacyFunction): Promise<LegacySource> {
  const status = encryptionStatus.safeParse(await run("e2ee_migration:status", {}));
  if (!status.success) throw new Error("Source is not a compatible legacy Radium deployment.");
  if (status.data.state?.frozen) {
    throw new Error("Legacy Radium detected, but the E2EE migration is frozen. Resolve it first.");
  }
  await readVerificationPage(run, "verifyWorkspaces", null);
  await readMigrationStatuses(run, ownershipSteps);
  return { cutoverComplete: status.data.state?.cutoverComplete ?? false };
}

/** Require a quiescent source before taking the pre-mutation backup. */
export async function requireIdleLegacySource(run: RunLegacyFunction): Promise<void> {
  const statuses = await readMigrationStatuses(run, [
    ...ownershipSteps,
    "credentialLimits",
    "chatMessagesToTable",
    "telemetryTracesToRequests",
  ]);
  if (statuses.some((status) => status.state === "inProgress")) {
    throw new Error(
      "Legacy Convex migrations are already running. Wait for them to finish, then retry.",
    );
  }
}

/**
 * Runs applicable backfills and exhausts every ownership verifier. The caller must quiesce
 * legacy writes and take a backup first. Never reset migration cursors or change E2EE policy.
 */
export async function prepareLegacySource(
  run: RunLegacyFunction,
  source: LegacySource,
): Promise<void> {
  if (!source.cutoverComplete) await runMigration(run, "runAll", ownershipSteps);

  for (const check of ownershipChecks) {
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const page = await readVerificationPage(run, check, cursor);
      const issues = Object.keys(page.issues);
      if (!page.pageClean || issues.length > 0) {
        throw new Error(
          `Source verification ${check} reported issues: ${issues.join(", ") || "see Convex logs"}.`,
        );
      }
      if (page.isDone) break;
      if (!page.continueCursor || cursors.has(page.continueCursor)) {
        throw new Error(`Source verification ${check} stopped advancing its cursor.`);
      }
      cursors.add(page.continueCursor);
      cursor = page.continueCursor;
    }
  }

  await runMigration(run, "runCredentialLimits", ["credentialLimits"]);
  // These older conversions write plaintext. The offline importer already carries
  // embedded chat history, but must refuse any surviving legacy telemetry tables.
  if (!source.cutoverComplete) {
    await runMigration(run, "runChatMessages", ["chatMessagesToTable"]);
    await runMigration(run, "runTelemetryTraces", ["telemetryTracesToRequests"]);
  }
}
