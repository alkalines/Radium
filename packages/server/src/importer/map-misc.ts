import { ACP_STOP_REASONS } from "contracts/acp/contract";
import type { AcpTurnModel, AcpTurnUsage } from "contracts/acp/contract";
import type { LoggingMetadata } from "contracts/logging";
import { NOTIFICATION_KINDS } from "contracts/notifications/contract";
import type { AgentTurnPricing, ModelsDevMatch } from "agent-runtime/db/schema/usage";
import type { SecretMetadata } from "platform/secrets/namespaces";

import { toBuffer } from "platform/db/bytes";
import {
  creationDate,
  msDate,
  optNumber,
  optObject,
  optString,
  reqBool,
  reqNumber,
  reqString,
  reqStringArray,
  rowWhere,
  tableRows,
} from "./convex-export";
import { addIssue, carryRowCustody, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * Notifications, push subscriptions, ACP agent definitions/catalogue prices and historical turn
 * usage, Secret Store rows, and operational log events. Notification boxes copy sealed (their
 * plaintext title/body columns are dropped by the new schema). ACP definitions without the
 * owner's authorization cannot be inserted (`authorization_*` is NOT NULL) and are dropped with
 * a count; session-bound ACP rows are not mapped here at all (see the report's skipped tables).
 * Secret Store rows copy verbatim — same envelope strings, namespaces and KEK versions — after
 * checking every version is configured on the target. Rows still under the legacy pre-workspace
 * namespaces (`provider:`, `balance:…:tools`, `mcp:`) copy verbatim too — unreachable on the new
 * server, kept for audit/rotation — and are counted in the report, never renamed or re-encrypted.
 */

type NotificationDelivery = {
  pushedAt: Date | null;
  pushDevices: number | null;
  pushDelivered: number | null;
};

/** Reads the Convex `delivery` object; records a refusal and returns `undefined` when malformed. */
function mapDelivery(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
): NotificationDelivery | undefined {
  const delivery = optObject(row, where, "delivery");
  if (!delivery) return { pushedAt: null, pushDevices: null, pushDelivered: null };
  if (delivery.channel !== "web_push") {
    addIssue(ctx, where, `unknown notification delivery channel ${String(delivery.channel)}`);
    return undefined;
  }
  const at = delivery.at;
  const devices = delivery.devices;
  if (typeof at !== "number" || typeof devices !== "number") {
    addIssue(ctx, where, "delivery must carry numeric at/devices");
    return undefined;
  }
  return {
    pushedAt: msDate(at),
    pushDevices: devices,
    pushDelivered: typeof delivery.delivered === "number" ? delivery.delivered : null,
  };
}

export function mapNotifications(ctx: ImportContext): void {
  const importedChats = new Set(ctx.plan.chats.map((chat) => chat.id));
  for (const row of tableRows(ctx.data, "notifications")) {
    const where = rowWhere("notifications", row);
    mapRow(ctx, where, () => {
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "notifications dropped (user missing)");
        return;
      }
      carryRowCustody(
        ctx,
        where,
        "notifications",
        row._id,
        {
          workspaceId: optString(row, where, "workspace") ?? null,
          chatId: optString(row, where, "chat") ?? null,
          userId,
        },
        row,
      );
      const kind = reqString(row, where, "kind");
      if (!(NOTIFICATION_KINDS as readonly string[]).includes(kind)) {
        addIssue(ctx, where, `unknown notification kind ${kind}`);
        return;
      }
      let workspaceId: string | null = null;
      const workspaceRaw = optString(row, where, "workspace");
      if (workspaceRaw !== undefined) {
        if (ctx.workspaceOwners.has(workspaceRaw)) {
          workspaceId = workspaceRaw;
        } else {
          noteRepair(ctx, "notification workspaces nulled (missing)");
        }
      }
      let chatId: string | null = null;
      const chatRaw = optString(row, where, "chat");
      if (chatRaw !== undefined) {
        const meta = ctx.chatMeta.get(chatRaw);
        if (
          importedChats.has(chatRaw) &&
          meta !== undefined &&
          (workspaceId === null || meta.workspaceId === workspaceId)
        ) {
          chatId = chatRaw;
        } else {
          noteRepair(ctx, "notification chats nulled (missing or foreign)");
        }
      }
      if (row.limitEvent !== undefined) {
        noteRepair(ctx, "notification limit-event links dropped");
      }

      let sealedKeyId: string | null = null;
      let sealedBox: Buffer | null = null;
      const sealed = optObject(row, where, "sealed");
      if (sealed) {
        if (typeof sealed.keyId !== "string" || !(sealed.box instanceof Uint8Array)) {
          addIssue(ctx, where, "sealed notification must carry a keyId and box bytes");
          return;
        }
        sealedKeyId = sealed.keyId;
        sealedBox = toBuffer(sealed.box);
      } else if (row.sealingPending === true) {
        noteRepair(ctx, "notifications imported unsealed (sealing pending at export)");
      }

      const delivery = mapDelivery(ctx, where, row);
      if (!delivery) return;
      const { pushedAt, pushDevices, pushDelivered } = delivery;

      const seenAt = optNumber(row, where, "seenAt");
      ctx.plan.notifications.push({
        id: row._id,
        userId,
        workspaceId,
        kind: kind as (typeof NOTIFICATION_KINDS)[number],
        chatId,
        sealedKeyId,
        sealedBox,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        seenAt: seenAt === undefined ? null : msDate(seenAt),
        pushedAt,
        pushDevices,
        pushDelivered,
      });
    });
  }

  const endpoints = new Set<string>();
  for (const row of tableRows(ctx.data, "push_subscriptions")) {
    const where = rowWhere("push_subscriptions", row);
    mapRow(ctx, where, () => {
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "push subscriptions dropped (user missing)");
        return;
      }
      const endpoint = reqString(row, where, "endpoint");
      if (endpoints.has(endpoint)) {
        addIssue(ctx, where, "duplicate push endpoint");
        return;
      }
      endpoints.add(endpoint);
      const lastDeliveredAt = optNumber(row, where, "lastDeliveredAt");
      ctx.plan.pushSubscriptions.push({
        id: row._id,
        userId,
        endpoint,
        p256dh: reqString(row, where, "p256dh"),
        auth: reqString(row, where, "auth"),
        label: reqString(row, where, "label"),
        createdAt: msDate(reqNumber(row, where, "createdAt")),
        lastDeliveredAt: lastDeliveredAt === undefined ? null : msDate(lastDeliveredAt),
      });
    });
  }
}

export function mapAcpLeftovers(ctx: ImportContext): void {
  const agentKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "acp_agents")) {
    const where = rowWhere("acp_agents", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const authorization = optObject(row, where, "authorization");
      if (!authorization) {
        noteRepair(ctx, "ACP agent definitions dropped (no owner authorization)");
        return;
      }
      const issuedAt = authorization.issuedAt;
      const signerKeyId = authorization.signerKeyId;
      const signature = authorization.signature;
      if (
        typeof issuedAt !== "number" ||
        typeof signerKeyId !== "string" ||
        !(signature instanceof Uint8Array)
      ) {
        addIssue(ctx, where, "agent authorization must carry issuedAt, signerKeyId and signature");
        return;
      }
      const agentId = reqString(row, where, "agentId");
      const key = `${workspaceId}\0${agentId}`;
      if (agentKeys.has(key)) {
        addIssue(ctx, where, `duplicate ACP agent ${agentId}`);
        return;
      }
      agentKeys.add(key);
      const source = reqString(row, where, "source");
      if (source !== "registry" && source !== "custom") {
        addIssue(ctx, where, `unknown agent source ${source}`);
        return;
      }
      const env = row.env;
      const gateway = optObject(row, where, "gateway");
      ctx.plan.acpAgents.push({
        id: row._id,
        workspaceId,
        agentId,
        name: reqString(row, where, "name"),
        command: reqString(row, where, "command"),
        args: reqStringArray(row, where, "args"),
        env: (Array.isArray(env) ? env : []) as { name: string; value: string }[],
        gateway: (gateway ?? null) as {
          enabled: boolean;
          env: { name: string; value: string }[];
        } | null,
        enabled: reqBool(row, where, "enabled"),
        source,
        icon: optString(row, where, "icon") ?? null,
        version: optString(row, where, "version") ?? null,
        authorizationIssuedAt: issuedAt,
        authorizationSignerKeyId: signerKeyId,
        authorizationSignature: toBuffer(signature),
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
      });
    });
  }

  const priceKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "acp_model_prices")) {
    const where = rowWhere("acp_model_prices", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const agentKey = reqString(row, where, "agentId");
      const model = reqString(row, where, "model");
      const key = `${workspaceId}\0${agentKey}\0${model}`;
      if (priceKeys.has(key)) {
        addIssue(ctx, where, "duplicate ACP model price row");
        return;
      }
      priceKeys.add(key);
      const checkedAt = optNumber(row, where, "checkedAt");
      ctx.plan.acpModelPrices.push({
        id: row._id,
        workspaceId,
        agentKey,
        model,
        name: reqString(row, where, "name"),
        description: optString(row, where, "description") ?? null,
        queued: reqBool(row, where, "queued"),
        checkedAt: checkedAt === undefined ? null : msDate(checkedAt),
        match: (optObject(row, where, "match") ?? null) as ModelsDevMatch | null,
      });
    });
  }

  const importedChats = new Set(ctx.plan.chats.map((chat) => chat.id));
  const usageKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "acp_usage")) {
    const where = rowWhere("acp_usage", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const chatId = reqString(row, where, "chat");
      if (!importedChats.has(chatId)) {
        noteRepair(ctx, "ACP turn usage dropped (chat not imported)");
        return;
      }
      const commandId = reqString(row, where, "command");
      const key = `${chatId}\0${commandId}`;
      if (usageKeys.has(key)) {
        addIssue(ctx, where, "duplicate ACP turn usage for command");
        return;
      }
      usageKeys.add(key);
      const userRaw = optString(row, where, "userId");
      const userId = userRaw !== undefined && ctx.userIds.has(userRaw) ? userRaw : null;
      const stopReason = optString(row, where, "stopReason");
      if (
        stopReason !== undefined &&
        !(ACP_STOP_REASONS as readonly string[]).includes(stopReason)
      ) {
        addIssue(ctx, where, `unknown stop reason ${stopReason}`);
        return;
      }
      const pricing = optObject(row, where, "pricing");
      if (!pricing) {
        addIssue(ctx, where, "ACP usage has no pricing object");
        return;
      }
      const pricingStatus = pricing.status;
      if (
        pricingStatus !== "pending" &&
        pricingStatus !== "priced" &&
        pricingStatus !== "unknown"
      ) {
        addIssue(ctx, where, `unknown pricing status ${String(pricingStatus)}`);
        return;
      }
      ctx.plan.acpUsage.push({
        id: row._id,
        workspaceId,
        chatId,
        // Historical Worker identity, kept as the plain label the column is: no FK by design.
        workerId: reqString(row, where, "worker"),
        agentId: reqString(row, where, "agentId"),
        commandId,
        userId,
        startedAt: msDate(reqNumber(row, where, "startedAt")),
        endedAt: msDate(reqNumber(row, where, "endedAt")),
        stopReason: (stopReason ?? null) as (typeof ACP_STOP_REASONS)[number] | null,
        model: (optObject(row, where, "model") ?? null) as AcpTurnModel | null,
        tokens: (optObject(row, where, "tokens") ?? null) as AcpTurnUsage | null,
        agentCost: (optObject(row, where, "agentCost") ?? null) as {
          amount: number;
          currency: string;
        } | null,
        pricing: pricing as AgentTurnPricing,
        pricingStatus,
        cost: typeof pricing.cost === "number" ? pricing.cost : null,
        priceKey: optString(row, where, "priceKey") ?? null,
      });
    });
  }
}

/** Whether a namespace is one of the dropped legacy pre-workspace forms. */
function isLegacyNamespace(namespace: string): boolean {
  return (
    namespace.startsWith("provider:") ||
    namespace.startsWith("balance:") ||
    namespace.startsWith("mcp:")
  );
}

export function mapSecrets(ctx: ImportContext): void {
  const seen = new Set<string>();
  const missingVersions = new Set<number>();
  for (const row of tableRows(ctx.data, "secretStore:secrets")) {
    const where = rowWhere("secretStore:secrets", row);
    mapRow(ctx, where, () => {
      const namespace = optString(row, where, "namespace") ?? "";
      const name = reqString(row, where, "name");
      const key = `${namespace}\0${name}`;
      if (seen.has(key)) {
        addIssue(ctx, where, "duplicate secret (namespace, name)");
        return;
      }
      seen.add(key);
      const expiresAt = optNumber(row, where, "expiresAt");
      if (expiresAt !== undefined && expiresAt <= ctx.now) {
        noteRepair(ctx, "expired secrets dropped");
        return;
      }
      if (expiresAt !== undefined) {
        noteRepair(ctx, "secrets imported without their expiry");
      }
      const keyVersion = reqNumber(row, where, "keyVersion");
      if (!Number.isInteger(keyVersion)) {
        addIssue(ctx, where, "keyVersion must be an integer");
        return;
      }
      if (!ctx.keyAvailable(keyVersion)) {
        missingVersions.add(keyVersion);
        return;
      }
      if (isLegacyNamespace(namespace)) {
        noteRepair(ctx, "legacy-namespace secrets copied verbatim (unreachable on new server)");
      }
      ctx.plan.secrets.push({
        id: row._id,
        namespace,
        name,
        encryptedValue: reqString(row, where, "encryptedValue"),
        iv: reqString(row, where, "iv"),
        wrappedDek: reqString(row, where, "wrappedDEK"),
        dekIv: reqString(row, where, "dekIv"),
        keyVersion,
        metadata: (optObject(row, where, "metadata") ?? null) as SecretMetadata | null,
        createdAt: creationDate(row),
        updatedAt: msDate(reqNumber(row, where, "updatedAt")),
      });
    });
  }
  for (const version of [...missingVersions].sort((a, b) => a - b)) {
    addIssue(
      ctx,
      "secrets",
      `SECRET_STORE_KEYS is missing KEK version ${version}; add the Convex deployment's keys before importing`,
    );
  }

  for (const row of tableRows(ctx.data, "secretStore:secretEvents")) {
    const where = rowWhere("secretStore:secretEvents", row);
    mapRow(ctx, where, () => {
      const type = reqString(row, where, "type");
      if (type !== "created" && type !== "updated" && type !== "deleted" && type !== "rotated") {
        addIssue(ctx, where, `unknown secret event type ${type}`);
        return;
      }
      ctx.plan.secretEvents.push({
        id: row._id,
        secretId: reqString(row, where, "secretId"),
        namespace: optString(row, where, "namespace") ?? "",
        name: reqString(row, where, "name"),
        type,
        metadata: (optObject(row, where, "metadata") ?? null) as Record<string, unknown> | null,
        createdAt: creationDate(row),
      });
    });
  }
}

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export function mapLogEvents(ctx: ImportContext): void {
  for (const row of tableRows(ctx.data, "logging:events")) {
    const where = rowWhere("logging:events", row);
    mapRow(ctx, where, () => {
      const level = reqString(row, where, "level");
      if (!(LOG_LEVELS as readonly string[]).includes(level)) {
        addIssue(ctx, where, `unknown log level ${level}`);
        return;
      }
      const actorIdRaw = reqString(row, where, "actorId");
      const actorId = ctx.userIds.has(actorIdRaw) ? actorIdRaw : null;
      if (actorId === null) {
        noteRepair(ctx, "log event actors unlinked (user missing)");
      }
      const correlation = optObject(row, where, "correlation");
      const text = (record: Record<string, unknown>, field: string) =>
        typeof record[field] === "string" ? record[field] : null;
      ctx.plan.logEvents.push({
        id: row._id,
        actorId,
        version: reqNumber(row, where, "version"),
        level: level as (typeof LOG_LEVELS)[number],
        event: reqString(row, where, "event"),
        message: optString(row, where, "message") ?? null,
        source: reqString(row, where, "source"),
        product: reqString(row, where, "product"),
        occurredAt: msDate(reqNumber(row, where, "timestamp")),
        receivedAt: msDate(reqNumber(row, where, "receivedAt")),
        requestId: correlation ? text(correlation, "requestId") : null,
        traceId: correlation ? text(correlation, "traceId") : null,
        correlationSessionId: correlation ? text(correlation, "sessionId") : null,
        metadata: (optObject(row, where, "metadata") ?? null) as LoggingMetadata | null,
      });
    });
  }
}
