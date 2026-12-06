import { toBuffer } from "platform/db/bytes";
import {
  asRecord,
  creationDate,
  msDate,
  optObject,
  optString,
  reqBytes,
  reqNumber,
  reqString,
  rowWhere,
  tableRows,
} from "./convex-export";
import { addIssue, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * Worker machine identities, their enrollment receipts, E2EE key sets and pairings. Identities
 * live in the `workerIdentity` component export (`workers`/`keys`/`enrollments`); the component's
 * public-key storage form (`algorithm`/`material`/`thumbprint`, with `material` the canonical
 * `JSON.stringify({kty,crv,x,y})`) is the same form the new server stores, so key material and
 * thumbprints transplant verbatim and an existing Worker recovers by key proof against its
 * imported enrollment receipt instead of re-enrolling. Presence (`tempDirectory`) and the Gateway
 * access columns fold into the worker row; the app-level `worker_enrollments` receipt table is
 * only read to resolve pairing enrollment references. Ephemeral reports (agent availability,
 * challenges, tasks) are not mapped: they are re-reported after cutover.
 */

type ComponentKey = { keyId: string; material: string; thumbprint: string };

/** Reads the component key rows into worker id → its single current key. */
function componentKeys(ctx: ImportContext): Map<string, ComponentKey> {
  const byWorker = new Map<string, ComponentKey>();
  const thumbprints = new Set<string>();
  for (const row of tableRows(ctx.data, "workerIdentity:keys")) {
    const where = rowWhere("workerIdentity:keys", row);
    mapRow(ctx, where, () => {
      const workerId = reqString(row, where, "workerId");
      const key = asRecord(where, "publicKey", row.publicKey);
      const algorithm = reqString(key, where, "algorithm");
      if (algorithm !== "ES256") {
        addIssue(ctx, where, `unsupported Worker key algorithm ${algorithm}`);
        return;
      }
      const material = reqString(key, where, "material");
      const thumbprint = reqString(key, where, "thumbprint");
      if (thumbprints.has(thumbprint)) {
        addIssue(ctx, where, "duplicate Worker key thumbprint");
        return;
      }
      thumbprints.add(thumbprint);
      if (byWorker.has(workerId)) {
        addIssue(
          ctx,
          where,
          `Worker ${workerId} has more than one key row; current key is ambiguous`,
        );
        return;
      }
      byWorker.set(workerId, { keyId: row._id, material, thumbprint });
    });
  }
  return byWorker;
}

function mapWorkerIdentities(ctx: ImportContext): void {
  const keys = componentKeys(ctx);
  const thumbprints = new Set<string>();
  for (const row of tableRows(ctx.data, "workerIdentity:workers")) {
    const where = rowWhere("workerIdentity:workers", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspaceId");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const status = reqString(row, where, "status");
      if (status !== "active" && status !== "revoked") {
        addIssue(ctx, where, `unknown Worker status ${status}`);
        return;
      }
      const key = keys.get(row._id);
      if (!key) {
        addIssue(ctx, where, `Worker ${row._id} has no key row in the export`);
        return;
      }
      if (thumbprints.has(key.thumbprint)) {
        addIssue(ctx, where, "two Workers share one key thumbprint");
        return;
      }
      thumbprints.add(key.thumbprint);
      ctx.workerWorkspaces.set(row._id, workspaceId);
      ctx.plan.workers.push({
        id: row._id,
        workspaceId,
        name: reqString(row, where, "name"),
        status,
        identityEpoch: reqNumber(row, where, "identityEpoch"),
        keyId: key.keyId,
        publicKey: key.material,
        thumbprint: key.thumbprint,
        tempDirectory: null,
        gatewayAccess: "off",
        gatewayTelemetry: "workspace",
        gatewayKeyId: null,
        createdAt: creationDate(row),
        revokedAt: null,
      });
    });
  }
}

function mapWorkerEnrollments(ctx: ImportContext): Set<string> {
  const imported = new Set<string>();
  const tokenHashes = new Set<string>();
  for (const row of tableRows(ctx.data, "workerIdentity:enrollments")) {
    const where = rowWhere("workerIdentity:enrollments", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspaceId");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const state = reqString(row, where, "state");
      if (state !== "pending" && state !== "completed" && state !== "revoked") {
        addIssue(ctx, where, `unknown enrollment state ${state}`);
        return;
      }
      const expiresAt = reqNumber(row, where, "expiresAt");
      const completion = optObject(row, where, "completion");
      if (!completion && state === "pending" && expiresAt <= ctx.now) {
        noteRepair(ctx, "expired pending Worker enrollments dropped");
        return;
      }
      const tokenHash = reqString(row, where, "tokenHash");
      if (tokenHashes.has(tokenHash)) {
        addIssue(ctx, where, "duplicate Worker enrollment token hash");
        return;
      }
      tokenHashes.add(tokenHash);
      let workerId: string | null = null;
      let requestId: string | null = null;
      if (completion) {
        workerId = reqString(completion, where, "workerId");
        requestId = reqString(completion, where, "requestId");
        if (ctx.workerWorkspaces.get(workerId) !== workspaceId) {
          addIssue(ctx, where, `enrollment completion Worker ${workerId} is not imported`);
          return;
        }
      }
      imported.add(row._id);
      ctx.plan.workerEnrollments.push({
        id: row._id,
        workspaceId,
        kind: "enroll",
        tokenHash,
        name: reqString(row, where, "name"),
        expiresAt: msDate(expiresAt),
        revoked: state === "revoked",
        workerId,
        requestId,
        createdAt: creationDate(row),
      });
    });
  }
  return imported;
}

/** Folds each Worker's latest reported temp directory into its worker row. */
function mapWorkerPresence(ctx: ImportContext): void {
  const byId = new Map(ctx.plan.workers.map((worker) => [worker.id, worker]));
  const latest = new Map<string, number>();
  for (const row of tableRows(ctx.data, "worker_presence")) {
    const where = rowWhere("worker_presence", row);
    mapRow(ctx, where, () => {
      const workerId = reqString(row, where, "workerId");
      const worker = byId.get(workerId);
      const workspaceId = reqString(row, where, "workspace");
      if (!worker || worker.workspaceId !== workspaceId) {
        noteRepair(ctx, "Worker presence dropped (worker missing or foreign)");
        return;
      }
      const tempDirectory = optString(row, where, "tempDirectory");
      if (tempDirectory === undefined) return;
      const at = reqNumber(row, where, "lastSeenAt");
      if (at < (latest.get(workerId) ?? -1)) return;
      latest.set(workerId, at);
      worker.tempDirectory = tempDirectory;
    });
  }
}

function mapWorkerE2eeKeys(ctx: ImportContext): void {
  const seen = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_worker_keys")) {
    const where = rowWhere("e2ee_worker_keys", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      const workerId = reqString(row, where, "workerId");
      if (ctx.workerWorkspaces.get(workerId) !== workspaceId) {
        noteRepair(ctx, "Worker E2EE keys dropped (worker missing or foreign)");
        return;
      }
      if (seen.has(workerId)) {
        addIssue(ctx, where, "duplicate Worker E2EE key set");
        return;
      }
      seen.add(workerId);
      ctx.plan.e2eeWorkerKeys.push({
        workerId,
        workspaceId,
        keyId: reqString(row, where, "keyId"),
        suite: reqNumber(row, where, "suite"),
        encryptionPublicKey: toBuffer(reqBytes(row, where, "encryptionPublicKey")),
        signingPublicKey: toBuffer(reqBytes(row, where, "signingPublicKey")),
        selfSignature: toBuffer(reqBytes(row, where, "selfSignature")),
        pairingMac: toBuffer(reqBytes(row, where, "pairingMac")),
        pairingId: reqString(row, where, "pairingId"),
        createdAt: msDate(reqNumber(row, where, "createdAt")),
      });
    });
  }
}

function mapWorkerPairings(ctx: ImportContext, enrollments: ReadonlySet<string>): void {
  // The app receipt table maps each app enrollment id to its component enrollment id.
  const componentByApp = new Map<string, string>();
  for (const row of tableRows(ctx.data, "worker_enrollments")) {
    const componentId = row.componentEnrollmentId;
    if (typeof componentId === "string") componentByApp.set(row._id, componentId);
  }
  const pairingKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_worker_pairings")) {
    const where = rowWhere("e2ee_worker_pairings", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const expiresAt = reqNumber(row, where, "expiresAt");
      if (expiresAt <= ctx.now) {
        noteRepair(ctx, "expired Worker pairings dropped");
        return;
      }
      const ownerUserId = reqString(row, where, "ownerUserId");
      if (!ctx.userIds.has(ownerUserId)) {
        noteRepair(ctx, "Worker pairings dropped (owner missing)");
        return;
      }
      const pairingId = reqString(row, where, "pairingId");
      const key = `${workspaceId}\0${pairingId}`;
      if (pairingKeys.has(key)) {
        addIssue(ctx, where, "duplicate Worker pairing id");
        return;
      }
      let workerId: string | null = null;
      const workerRaw = optString(row, where, "workerId");
      if (workerRaw !== undefined) {
        if (ctx.workerWorkspaces.get(workerRaw) !== workspaceId) {
          noteRepair(ctx, "Worker pairings dropped (worker missing or foreign)");
          return;
        }
        workerId = workerRaw;
      }
      let enrollmentId: string | null = null;
      const enrollmentRaw = optString(row, where, "enrollment");
      if (enrollmentRaw !== undefined) {
        const componentId = componentByApp.get(enrollmentRaw);
        if (componentId === undefined || !enrollments.has(componentId)) {
          noteRepair(ctx, "Worker pairings dropped (enrollment missing)");
          return;
        }
        enrollmentId = componentId;
      }
      if (workerId === null && enrollmentId === null) {
        addIssue(ctx, where, "pairing binds neither a Worker nor an enrollment");
        return;
      }
      pairingKeys.add(key);
      ctx.plan.e2eeWorkerPairings.push({
        id: row._id,
        workspaceId,
        pairingId,
        ownerUserId,
        workerId,
        enrollmentId,
        sealedSecret: toBuffer(reqBytes(row, where, "sealedSecret")),
        expiresAt: msDate(expiresAt),
      });
    });
  }
}

/**
 * Workers, enrollments, presence, E2EE keys and pairings. Runs before projects (folders read
 * `workerWorkspaces`) and API keys; Gateway columns are folded by {@link mapWorkerGateway}
 * after the keys they reference are imported.
 */
export function mapWorkers(ctx: ImportContext): void {
  mapWorkerIdentities(ctx);
  const enrollments = mapWorkerEnrollments(ctx);
  mapWorkerPresence(ctx);
  mapWorkerE2eeKeys(ctx);
  mapWorkerPairings(ctx, enrollments);
}

const GATEWAY_ACCESSES = ["off", "pending", "active", "missing"] as const;

/** Folds `worker_gateway` rows into worker Gateway columns; runs after API keys are imported. */
export function mapWorkerGateway(ctx: ImportContext): void {
  const byId = new Map(ctx.plan.workers.map((worker) => [worker.id, worker]));
  for (const row of tableRows(ctx.data, "worker_gateway")) {
    const where = rowWhere("worker_gateway", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      const workerId = reqString(row, where, "worker");
      const worker = byId.get(workerId);
      if (!worker || worker.workspaceId !== workspaceId) {
        noteRepair(ctx, "Worker Gateway state dropped (worker missing or foreign)");
        return;
      }
      const access = reqString(row, where, "access");
      if (!(GATEWAY_ACCESSES as readonly string[]).includes(access)) {
        addIssue(ctx, where, `unknown Worker Gateway access ${access}`);
        return;
      }
      const telemetry = reqString(row, where, "telemetry");
      if (telemetry !== "workspace" && telemetry !== "off") {
        addIssue(ctx, where, `unknown Worker Gateway telemetry mode ${telemetry}`);
        return;
      }
      // Convex marks a revoked mint as `missing` with no key; on the new server that is a
      // Worker that may mint a fresh key (`pending`).
      if (access === "missing") {
        noteRepair(ctx, "Worker Gateway access missing mapped to pending (key revoked)");
      }
      if (access === "missing" || access === "pending") {
        worker.gatewayAccess = "pending";
      } else if (access === "active") {
        worker.gatewayAccess = "active";
      } else {
        worker.gatewayAccess = "off";
      }
      worker.gatewayTelemetry = telemetry;
      const keyRaw = optString(row, where, "key");
      if (keyRaw !== undefined) {
        if (ctx.importedApiKeyIds.has(keyRaw)) {
          worker.gatewayKeyId = keyRaw;
        } else {
          noteRepair(ctx, "Worker Gateway keys unlinked (key missing)");
        }
      }
    });
  }
}
