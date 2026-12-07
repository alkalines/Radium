import { describe, expect, test } from "bun:test";

import { parseConvexExport } from "./convex-export";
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

  test("skips _tables schema metadata entries a real export carries", () => {
    const zip = new ExportZip(
      buildExportZip([
        { name: "_tables/documents.jsonl", data: '{"name":"workspaces"}\n' },
        { name: "_components/betterAuth/_tables/documents.jsonl", data: '{"name":"user"}\n' },
        { name: "workspaces/documents.jsonl", data: '{"_id":"ws1","_creationTime":1}\n' },
      ]),
    );
    const data = parseConvexExport(zip);
    expect([...data.tables.keys()]).toEqual(["workspaces"]);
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
    // The Worker API key imports with its Worker; the unsigned ACP definition is dropped.
    expect(rows.apiKeys.map((key) => key.id)).toEqual(["key1", "workerkey1"]);
    expect(rows.apiKeys[1]?.workerId).toBe("oldworker");
    expect(rows.acpAgents.map((agent) => agent.agentId)).toEqual(["codex"]);
    expect(rows.secrets).toHaveLength(secretFixtureRows().rows.length);
    expect(planned.repairs.get("legacy telemetry blobs skipped")).toBe(1);
    // Worker identity, enrollment receipt, E2EE keys/pairing and the project folder import.
    expect(rows.workers).toHaveLength(1);
    expect(rows.workers[0]?.keyId).toBe("workerkey-identity1");
    expect(rows.workers[0]?.thumbprint).toBe("thumb-oldworker");
    expect(rows.workers[0]?.tempDirectory).toBe("/tmp/worker");
    expect(rows.workers[0]?.gatewayAccess).toBe("active");
    expect(rows.workers[0]?.gatewayKeyId).toBe("workerkey1");
    expect(rows.workerEnrollments.map((enrollment) => enrollment.id)).toEqual(["enroll1"]);
    expect(rows.workerEnrollments[0]?.workerId).toBe("oldworker");
    expect(rows.e2eeWorkerKeys.map((keys) => keys.workerId)).toEqual(["oldworker"]);
    expect(rows.e2eeWorkerPairings.map((pairing) => pairing.pairingId)).toEqual(["pairing-1"]);
    expect(rows.projectFolders).toEqual([
      { projectId: "proj1", workerId: "oldworker", directory: "/tmp/proj", isDefault: true },
    ]);
  });

  test("refuses only when the E2EE migration is frozen mid-run", () => {
    const tables = structuredClone(validTables());
    const state = tables.e2ee_migration_state![0]!;
    state.cutoverComplete = false;
    expect(plan(tables).issues).toEqual([]);

    const frozen = structuredClone(validTables());
    frozen.e2ee_migration_state![0]!.frozen = true;
    const planned = plan(frozen);
    expect(planned.issues.some((issue) => issue.where.startsWith("e2ee_migration_state"))).toBe(
      true,
    );
  });

  test("refuses when a migration step errored or is not done (missing records alone do not refuse)", () => {
    // No step records at all: native-workspace deployments may have none, and that alone passes.
    const missing = structuredClone(validTables());
    missing["migrations:migrations"] = [];
    expect(plan(missing).issues).toEqual([]);

    // A present-but-unfinished step is an export taken before runAll completed: refuse.
    // planImport only surfaces the refusal as an issue; run.ts writes nothing when issues exist.
    const notDone = structuredClone(validTables());
    notDone["migrations:migrations"]![0]!.isDone = false;
    const notDonePlan = plan(notDone);
    expect(
      notDonePlan.issues.some(
        (issue) =>
          issue.where.startsWith("migrations") && issue.message.includes("has not finished"),
      ),
    ).toBe(true);

    const errored = structuredClone(validTables());
    errored["migrations:migrations"]![0]!.error = "boom";
    const planned = plan(errored);
    expect(planned.issues.some((issue) => issue.message.includes("ended with an error"))).toBe(
      true,
    );
  });

  test("carries custody boxes into sidecars verbatim", () => {
    const tables = structuredClone(validTables());
    tables.chat_messages![0]!.legacyContent = {
      kind: "custody",
      keyId: "custody-key",
      epoch: 1,
      box: { $bytes: "AA==" },
    };
    const planned = plan(tables);
    expect(planned.issues).toEqual([]);
    expect(planned.plan.legacyCustody).toHaveLength(1);
    expect(planned.plan.legacyCustody[0]?.tableName).toBe("chat_messages");
    expect(planned.plan.legacyCustody[0]?.keyId).toBe("custody-key");
    expect([...(planned.plan.legacyCustody[0]?.box ?? [])]).toEqual([0]);
  });

  test("notification custody carries the resolved workspace, not a dangling raw id", () => {
    const tables = structuredClone(validTables());
    const notification = tables.notifications![0]!;
    notification!.workspace = "ws-ghost";
    notification!.legacyContent = {
      kind: "custody",
      keyId: "custody-key",
      epoch: 1,
      box: { $bytes: "AA==" },
    };
    const planned = plan(tables);
    expect(planned.issues).toEqual([]);
    expect(planned.plan.notifications[0]?.workspaceId).toBeNull();
    expect(planned.plan.legacyCustody).toHaveLength(1);
    expect(planned.plan.legacyCustody[0]?.tableName).toBe("notifications");
    expect(planned.plan.legacyCustody[0]?.workspaceId).toBeNull();
    expect(planned.plan.legacyCustody[0]?.userId).toBe("userowner");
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

  test("carries a workspace name in custody kind as a sidecar", () => {
    const tables = structuredClone(validTables());
    const workspace = tables.workspaces![0]!;
    (workspace.legacyContent as Record<string, unknown>).kind = "custody";
    const planned = plan(tables);
    expect(planned.issues).toEqual([]);
    expect(planned.plan.workspaces[0]?.nameBox).toBeNull();
    expect(planned.plan.legacyCustody.map((row) => row.tableName)).toEqual(["workspaces"]);
  });

  test("custody-seals plaintext chat titles and non-default plaintext project names", () => {
    const titled = structuredClone(validTables());
    titled.aisdk_chats![0]!.title = "Hello";
    const titledPlan = plan(titled);
    expect(titledPlan.issues).toEqual([]);
    expect(titledPlan.plan.custodyPayloads.map((row) => row.tableName)).toEqual(["aisdk_chats"]);

    const renamed = structuredClone(validTables());
    const project = renamed.projects![0]!;
    project.name = "Renamed";
    delete project.legacyContent;
    const renamedPlan = plan(renamed);
    expect(renamedPlan.issues).toEqual([]);
    expect(renamedPlan.plan.custodyPayloads.map((row) => row.tableName)).toEqual(["projects"]);
    expect(renamedPlan.plan.projects[0]?.nameBox).toBeNull();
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

  test("drops project folders whose Worker was not imported", () => {
    const tables = structuredClone(validTables());
    tables.projects![0]!.folders = [{ workerId: "ghostworker", directory: "/tmp/proj" }];
    delete tables.projects![0]!.defaultWorkerId;
    const planned = plan(tables);
    expect(planned.issues).toEqual([]);
    expect(planned.plan.projectFolders).toEqual([]);
    expect(planned.repairs.get("project folders dropped (worker missing or foreign)")).toBe(1);
  });

  test("refuses a chat key epoch with no wrap and a stale workspace epoch", () => {
    const tables = structuredClone(validTables());
    tables.e2ee_chat_key_wraps = [];
    expect(plan(tables).issues.some((issue) => issue.message.includes("has no wrap"))).toBe(true);

    const stale = structuredClone(validTables());
    stale.workspaces![0]!.keyEpoch = 9;
    expect(
      plan(stale).issues.some((issue) => issue.message.includes("not its newest key epoch")),
    ).toBe(true);
  });

  test("copies legacy-namespace secrets verbatim and reports them", () => {
    const tables = structuredClone(validTables());
    const [secret] = tables["secretStore:secrets"]!;
    secret!.namespace = "provider:openai";
    const planned = plan(tables);
    expect(planned.issues).toEqual([]);
    expect(planned.plan.secrets[0]?.namespace).toBe("provider:openai");
    expect(
      planned.repairs.get("legacy-namespace secrets copied verbatim (unreachable on new server)"),
    ).toBe(1);
  });

  test("attributes a completion via its chat when the bill has no workspace", () => {
    const tables = structuredClone(validTables());
    const bill = tables.chat_completions![0]!.bill as Record<string, unknown>;
    delete bill.workspace;
    const planned = plan(tables);
    expect(planned.issues).toEqual([]);
    expect(planned.plan.chatCompletions).toHaveLength(1);
    expect(planned.plan.chatCompletions[0]?.workspaceId).toBe("ws1");
  });
});
