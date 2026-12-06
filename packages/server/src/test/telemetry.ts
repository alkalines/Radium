import { randomBytes } from "radium-crypto";

import { newId } from "platform/db/id";
import {
  telemetryBlobs,
  telemetryNodes,
  telemetryRequests,
  telemetrySessions,
  telemetryToolsetTools,
} from "observability/db/schema/telemetry";
import type { Database } from "platform/ports/types";

/*
 * Direct inserts of telemetry rows for the read, retention and collection suites, so they do not
 * depend on capture. Hashes are random: nothing here exercises content addressing.
 */

type BlobKind = "message" | "system" | "tool" | "toolset" | "params" | "headers";

/** A blob; `sealed` stores random sealed bytes (content recorded), otherwise fingerprint only. */
export async function insertBlob(
  db: Database,
  workspaceId: string,
  options: { kind?: BlobKind; sealed?: boolean } = {},
): Promise<string> {
  const id = newId();
  await db.insert(telemetryBlobs).values({
    id,
    workspaceId,
    hash: newId(),
    kind: options.kind ?? "message",
    size: 42,
    ...(options.sealed
      ? {
          sealedEpoch: 1,
          sealedRequestId: `capture-${id}`,
          sealedCapsule: Buffer.from(randomBytes(32)),
          sealedEnvelope: Buffer.from(randomBytes(48)),
        }
      : {}),
  });
  return id;
}

/** A chain of message nodes (new blobs), root first; `parentId` continues an existing chain. */
export async function insertChain(
  db: Database,
  workspaceId: string,
  length: number,
  options: { parentId?: string; parentDepth?: number; sealed?: boolean } = {},
): Promise<{ nodeIds: string[]; blobIds: string[] }> {
  const nodeIds: string[] = [];
  const blobIds: string[] = [];
  let parentId = options.parentId ?? null;
  let depth = options.parentDepth ?? 0;
  for (let index = 0; index < length; index++) {
    const blobId = await insertBlob(db, workspaceId, { sealed: options.sealed });
    const id = newId();
    depth += 1;
    await db.insert(telemetryNodes).values({
      id,
      workspaceId,
      hash: newId(),
      parentId,
      blobId,
      depth,
      origin: "input",
    });
    nodeIds.push(id);
    blobIds.push(blobId);
    parentId = id;
  }
  return { nodeIds, blobIds };
}

/** A toolset blob with its ordered tool blobs. */
export async function insertToolset(
  db: Database,
  workspaceId: string,
  tools: number | string[],
): Promise<{ toolsetId: string; toolIds: string[] }> {
  const toolsetId = await insertBlob(db, workspaceId, { kind: "toolset" });
  const toolIds = Array.isArray(tools)
    ? tools
    : await Promise.all(
        Array.from({ length: tools }, () => insertBlob(db, workspaceId, { kind: "tool" })),
      );
  await db
    .insert(telemetryToolsetTools)
    .values(toolIds.map((toolId, position) => ({ toolsetId, position, toolId })));
  return { toolsetId, toolIds };
}

export async function insertSession(
  db: Database,
  workspaceId: string,
  options: Partial<typeof telemetrySessions.$inferInsert> = {},
): Promise<string> {
  const id = options.id ?? newId();
  await db.insert(telemetrySessions).values({
    key: `session-${id}`,
    startedAt: new Date(),
    ...options,
    id,
    workspaceId,
  });
  return id;
}

/** A request row; defaults to a successful Gateway request started now. */
export async function insertRequest(
  db: Database,
  workspaceId: string,
  options: Partial<typeof telemetryRequests.$inferInsert> = {},
): Promise<string> {
  const id = options.id ?? newId();
  const startedAt = options.startedAt ?? new Date();
  await db.insert(telemetryRequests).values({
    requestId: newId(),
    source: options.chatId ? "chatroom" : "gateway",
    model: "test/model",
    stream: false,
    status: "ok",
    endedAt: new Date(startedAt.getTime() + 100),
    durationMs: 100,
    attempts: [],
    recordsInputs: true,
    recordsOutputs: true,
    lineageKind: "root",
    ...options,
    id,
    workspaceId,
    startedAt,
  });
  return id;
}
