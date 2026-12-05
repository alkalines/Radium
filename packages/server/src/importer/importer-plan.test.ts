import { describe, expect, test } from "bun:test";

import { planImport } from "./run";
import {
  buildConvexExport,
  buildExportZip,
  secretFixtureRows,
  validStorage,
  validTables,
} from "./test-fixture";
import { ExportZip } from "./zip";

const allKeys = () => true;

function plan(
  tables: Record<string, Record<string, unknown>[]>,
  storage: Record<string, Uint8Array> = validStorage(),
  keyAvailable: (version: number) => boolean = allKeys,
) {
  return planImport(buildConvexExport(tables, storage), keyAvailable, 1764200000000);
}

describe("export ZIP reader", () => {
  test("reads stored and deflated entries", () => {
    const zip = new ExportZip(
      buildExportZip([
        { name: "a/documents.jsonl", data: '{"_id":"1"}\n' },
        { name: "b/blob.bin", data: new Uint8Array([1, 2, 3]), deflate: true },
      ]),
    );
    expect(zip.text("a/documents.jsonl")).toBe('{"_id":"1"}\n');
    expect([...zip.read("b/blob.bin")]).toEqual([1, 2, 3]);
    expect(zip.has("missing")).toBe(false);
  });

  test("rejects a corrupted entry", () => {
    const bytes = buildExportZip([{ name: "x/documents.jsonl", data: "hello" }]);
    const corrupted = new Uint8Array(bytes);
    const dataOffset = 30 + "x/documents.jsonl".length + 2;
    corrupted[dataOffset] = corrupted[dataOffset]! ^ 0xff;
    expect(() => new ExportZip(corrupted).read("x/documents.jsonl")).toThrow(/CRC-32/);
  });

  test("rejects a non-ZIP input", () => {
    expect(() => new ExportZip(new TextEncoder().encode("not a zip"))).toThrow(/not a ZIP/);
  });
});

describe("import planning", () => {
  test("the valid fixture plans cleanly with the expected counts", () => {
    const planned = plan(validTables());
    expect(planned.issues).toEqual([]);
    const { plan: rows } = planned;
    expect(rows.users).toHaveLength(2);
    // The expired session is dropped; the live one (and the OPAQUE account) copy verbatim.
    expect(rows.sessions).toHaveLength(1);
    expect(rows.accounts[0]?.registrationRecord).toBe("opaque-registration-record");
    expect(rows.workspaces[0]?.nameKeyId).toBe("member-key-1");
    expect([...(rows.workspaces[0]?.nameBox ?? [])]).toEqual([1, 2, 3, 4]);
    expect(rows.chatMessages[0]?.envelope.byteLength).toBe(3);
    expect(rows.files).toHaveLength(1);
    expect(rows.blobsToWrite).toHaveLength(1);
    expect([...rows.blobsToWrite[0]!.bytes]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // Four blobs import (legacy kind skipped); the storage-backed envelope is read from _storage.
    expect(rows.telemetryBlobs).toHaveLength(4);
    const stored = rows.telemetryBlobs.find((blob) => blob.id === "blob2");
    expect(stored?.sealedEnvelope?.byteLength).toBe(4);
    expect(rows.telemetryNodes).toHaveLength(2);
    // Upstream error text is stripped from attempts.
    const attempt = rows.telemetryRequests[0]?.attempts[0] as Record<string, unknown>;
    expect(attempt.message).toBeUndefined();
    // cred2's copied snapshot plus cred1's synthesized one.
    expect(rows.credentialLimits).toHaveLength(2);
    // The Worker API key and the unsigned ACP definition are dropped.
    expect(rows.apiKeys.map((key) => key.id)).toEqual(["key1"]);
    expect(rows.acpAgents.map((agent) => agent.agentId)).toEqual(["codex"]);
    expect(rows.secrets).toHaveLength(secretFixtureRows().rows.length);
    expect(planned.repairs.get("Worker API keys dropped (re-enrollment mints fresh keys)")).toBe(1);
    expect(planned.repairs.get("legacy telemetry blobs skipped")).toBe(1);
  });

  test("refuses when the E2EE cutover is incomplete", () => {
    const tables = structuredClone(validTables());
    const state = tables.e2ee_migration_state![0]!;
    state.cutoverComplete = false;
    const planned = plan(tables);
    expect(planned.issues.some((issue) => issue.where.startsWith("e2ee_migration_state"))).toBe(
      true,
    );
  });

  test("refuses when an ownership step has no completed record", () => {
    const tables = structuredClone(validTables());
    tables["migrations:migrations"] = tables["migrations:migrations"]!.slice(1);
    const planned = plan(tables);
    expect(planned.issues.some((issue) => issue.message.includes("workspacesFromBalances"))).toBe(
      true,
    );
  });

  test("refuses rows that still need legacyContent custody", () => {
    const tables = structuredClone(validTables());
    tables.chat_messages![0]!.legacyContent = {
      kind: "custody",
      keyId: "custody-key",
      epoch: 1,
      box: { $bytes: "AA==" },
    };
    const planned = plan(tables);
    expect(planned.issues.some((issue) => issue.where === "chat_messages")).toBe(true);
  });

  test("legacyContent on tables the new schema drops does not block the import", () => {
    const tables = structuredClone(validTables());
    tables.chat_frames![0]!.legacyContent = {
      kind: "chat",
      keyId: "chat-key-1",
      epoch: 1,
      box: { $bytes: "AA==" },
    };
    tables.e2ee_legacy_custody = [
      { _id: "custody1", _creationTime: 1764200000, table: "chat_frames", record: "frame1" },
    ];
    expect(plan(tables).issues).toEqual([]);
  });

  test("refuses a workspace sealed name in custody kind", () => {
    const tables = structuredClone(validTables());
    const workspace = tables.workspaces![0]!;
    (workspace.legacyContent as Record<string, unknown>).kind = "custody";
    const planned = plan(tables);
    expect(planned.issues.some((issue) => issue.where === "workspaces")).toBe(true);
  });

  test("refuses plaintext chat titles and non-default plaintext project names", () => {
    const titled = structuredClone(validTables());
    titled.aisdk_chats![0]!.title = "Hello";
    expect(plan(titled).issues.some((issue) => issue.message.includes("plaintext title"))).toBe(
      true,
    );

    const renamed = structuredClone(validTables());
    const project = renamed.projects![0]!;
    project.name = "Renamed";
    delete project.legacyContent;
    expect(plan(renamed).issues.some((issue) => issue.message.includes("sealed box"))).toBe(true);
  });

  test("refuses when a Secret Store KEK version is not configured", () => {
    const planned = plan(validTables(), validStorage(), (version) => version === 1);
    expect(planned.issues.some((issue) => issue.message.includes("KEK version 2"))).toBe(true);
  });

  test("refuses when stored files are missing from the export", () => {
    const planned = plan(validTables(), {});
    expect(planned.issues.some((issue) => issue.message.includes("--include-file-storage"))).toBe(
      true,
    );
  });

  test("refuses a chat completion whose workspace was never backfilled", () => {
    const tables = structuredClone(validTables());
    const bill = tables.chat_completions![0]!.bill as Record<string, unknown>;
    delete bill.workspace;
    const planned = plan(tables);
    expect(
      planned.issues.some((issue) => issue.message.includes("no workspace ownership mapping")),
    ).toBe(true);
  });
});
