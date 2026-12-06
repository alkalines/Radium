/**
 * One-shot import of a `convex export` ZIP into this server's Postgres and blob store (T11).
 *
 *   bunx convex export --include-file-storage --path /tmp/radium-export.zip   (on Convex)
 *   bun run import:convex /tmp/radium-export.zip [--dry-run] [--allow-nonempty] [--reject-unmapped-data]
 *
 * The target database must be empty (it refuses otherwise); `--allow-nonempty` is for tests and
 * recovery. `--dry-run` parses, maps and reports without touching the database or blob store.
 * Secret Store KEK versions in the export must all be present in `SECRET_STORE_KEYS`.
 */
import { readFile } from "node:fs/promises";

import { readEnv } from "platform/env";
import {
  ImportRefusedError,
  buildReport,
  planImport,
  runImport,
  type ImportReport,
} from "../src/importer/run";
import { createPorts } from "platform/ports";
import { loadSecretKeyring, parseKeyEntries } from "platform/secrets/keys";
import { SecretStore } from "platform/secrets/store";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const allowNonempty = args.includes("--allow-nonempty");
const rejectUnmappedData = args.includes("--reject-unmapped-data");
const zipPath = args.find((arg) => !arg.startsWith("--"));

if (!zipPath) {
  console.error(
    "Usage: bun run import:convex <export.zip> [--dry-run] [--allow-nonempty] [--reject-unmapped-data]",
  );
  process.exit(2);
}

function printReport(report: ImportReport, dry: boolean): void {
  console.log(dry ? "Dry run: nothing was written." : "Import complete.");
  console.log("\nTables (exported -> imported):");
  for (const [name, counts] of Object.entries(report.tables).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    console.log(`  ${name}: ${counts.exported} -> ${counts.imported}`);
  }
  const skipped = Object.entries(report.skipped);
  if (skipped.length > 0) {
    console.log("\nNot carried by the new schema:");
    for (const [name, n] of skipped.sort(([a], [b]) => a.localeCompare(b))) {
      console.log(`  ${name}: ${n} row(s) skipped`);
    }
  }
  const unknown = Object.entries(report.unknown);
  if (unknown.length > 0) {
    console.log("\nUnknown tables (not imported, review before cutover):");
    for (const [name, n] of unknown.sort(([a], [b]) => a.localeCompare(b))) {
      console.log(`  ${name}: ${n} row(s)`);
    }
  }
  const repairs = Object.entries(report.repairs);
  if (repairs.length > 0) {
    console.log("\nRepairs and drops:");
    for (const [label, n] of repairs) {
      console.log(`  ${label}: ${n}`);
    }
  }
  console.log(
    `\nBlobs: ${dry ? "would write" : "wrote"} ${report.blobsWritten} of ${report.storageFilesExported} stored file(s) in the export.`,
  );
}

try {
  const env = readEnv();
  const source = new Uint8Array(await readFile(zipPath));
  const keyVersions = new Set(parseKeyEntries(env.SECRET_STORE_KEYS).map((entry) => entry.version));
  const planned = planImport(source, (version) => keyVersions.has(version));

  if (planned.issues.length > 0) {
    throw new ImportRefusedError(planned.issues);
  }

  if (dryRun || rejectUnmappedData) {
    const report = buildReport(planned);
    const remaining = [
      ...Object.keys(report.unknown).filter((name) => (report.unknown[name] ?? 0) > 0),
      ...["telemetry_traces", "telemetry_spans", "telemetry_payloads"].filter(
        (name) => (report.skipped[name] ?? 0) > 0,
      ),
    ];
    if (rejectUnmappedData && remaining.length > 0) {
      throw new Error(
        `Cutover refused: ${remaining.join(", ")} would be skipped. Keep the export and review these tables before importing.`,
      );
    }
    if (dryRun) {
      printReport(report, true);
      process.exit(0);
    }
  }

  const keyring = await loadSecretKeyring(env.SECRET_STORE_KEYS);
  const ports = await createPorts(env);
  try {
    const result = await runImport(planned, {
      db: ports.db,
      blobs: ports.blobs,
      allowNonempty,
      secretStore: new SecretStore(keyring),
    });
    printReport(result, false);
  } finally {
    await ports.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
