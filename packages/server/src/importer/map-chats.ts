import { createHash } from "node:crypto";

import { MEDIA_TYPE_PATTERN, MAX_ENCRYPTED_FILE_BYTES } from "contracts/files";
import type { ChatWorkerGrant, ChatWorkerTool } from "contracts/worker/chat-tools";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import {
  asRecord,
  decodeBase64,
  creationDate,
  msDate,
  optBool,
  optBytes,
  optNumber,
  optObject,
  optString,
  optStringArray,
  reqBytes,
  reqNumber,
  reqString,
  reqStringArray,
  rowWhere,
  tableRows,
} from "./convex-export";
import { stringRecord } from "./map-gateway";
import {
  addCustodyPayload,
  addIssue,
  carryCustodyBox,
  mapRow,
  noteRepair,
  type ImportContext,
} from "./plan";

/**
 * MCP servers, chats with their members, capsules, sealed messages and chat keys, and chat
 * attachments. Native sealed content imports as-is; legacy plaintext (titles, queues, embedded
 * or row messages) is custody-sealed at import and custody boxes carry into sidecars, both
 * released when the chat's first key epoch appears. Plaintext file rows still refuse. Worker
 * selections transplant against the imported Workers; ACP bindings are dropped and counted.
 * Attachments keep
 * their Convex storage id as the file id, so the legacy `/api/storage/<id>#rf1…` URLs sealed
 * inside old messages resolve to the imported blob; the server and web parsers recognize that
 * path shape for imported files.
 */

const CHAT_SCOPES = ["personal", "shared", "workspace"] as const;
const INTERRUPTION_KINDS = ["interrupted", "failed", "step_limit"] as const;
const WRAP_RECIPIENTS = ["workspace", "identity"] as const;

export function mapMcpServers(ctx: ImportContext): void {
  for (const row of tableRows(ctx.data, "mcp_servers")) {
    const where = rowWhere("mcp_servers", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "MCP server creators nulled (user missing)");
      }
      const transport = reqString(row, where, "transport");
      if (transport !== "http") {
        addIssue(ctx, where, `unsupported MCP transport ${transport}`);
        return;
      }
      const auth = optObject(row, where, "auth");
      const authType = auth?.type;
      if (authType !== "none" && authType !== "bearer") {
        addIssue(ctx, where, `unknown MCP auth type ${String(authType)}`);
        return;
      }
      ctx.plan.mcpServers.push({
        id: row._id,
        workspaceId,
        userId: ctx.userIds.has(userId) ? userId : null,
        name: reqString(row, where, "name"),
        url: reqString(row, where, "url"),
        transport: "http",
        authType,
        preview:
          row.preview === undefined
            ? null
            : stringRecord(ctx, where, "preview", optObject(row, where, "preview") ?? {}),
        codeMode: optBool(row, where, "codeMode", true),
        createdAt: creationDate(row),
      });
    });
  }
}

function sealedBox(
  ctx: ImportContext,
  where: string,
  field: string,
  box: Record<string, unknown>,
): { epoch: number; bytes: Buffer } | undefined {
  const epoch = box.epoch;
  const bytes = box.box;
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 1) {
    addIssue(ctx, where, `${field}.epoch must be a positive integer`);
    return undefined;
  }
  if (!(bytes instanceof Uint8Array)) {
    addIssue(ctx, where, `${field}.box must be bytes`);
    return undefined;
  }
  return { epoch, bytes: toBuffer(bytes) };
}

/**
 * Collects the chat row's legacy plaintext (title/emoji/embedded history/queued prompt) into a
 * custody payload. Payload shape mirrors Convex's Phase 9 chat adapter field subset.
 */
function chatCustodyPayload(
  ctx: ImportContext,
  where: string,
  workspaceId: string,
  userId: string,
  chatId: string,
  row: Record<string, unknown>,
  interruptionMessage?: string | null,
): void {
  const value: Record<string, unknown> = {};
  if (typeof row.title === "string" && row.title !== "") value.title = row.title;
  if (typeof row.emoji === "string" && row.emoji !== "") value.emoji = row.emoji;
  if (Array.isArray(row.messages) && row.messages.length > 0) value.messages = row.messages;
  if (row.messages_queue !== undefined && row.messages_queue !== null) {
    value.messages_queue = row.messages_queue;
  }
  if (Array.isArray(row.chat_completions) && row.chat_completions.length > 0) {
    noteRepair(ctx, "chats' deprecated completion lists dropped");
  }
  if (row.balance !== undefined) {
    noteRepair(ctx, "chats' legacy balance pointers dropped");
  }
  if (interruptionMessage) value.interruptionMessage = interruptionMessage;
  if (Object.keys(value).length === 0) return;
  addCustodyPayload(
    ctx,
    where,
    {
      workspaceId,
      chatId,
      userId,
      tableName: "aisdk_chats",
      recordId: chatId,
    },
    value,
  );
}

/** Reads one sealed box field: `null` when absent, `undefined` when refused. */
function sealedField(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
  field: string,
): { epoch: number; bytes: Buffer } | null | undefined {
  const raw = optObject(row, where, field);
  if (!raw) return null;
  return sealedBox(ctx, where, field, raw);
}

/** Reads the interruption kind; a non-empty message is legacy plaintext for the custody payload. */
function chatInterruptionOf(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
): { kind: string | null; message: string | null } | undefined {
  const raw = optObject(row, where, "interruption");
  if (!raw) return { kind: null, message: null };
  const kind = raw.kind;
  if (typeof kind !== "string" || !(INTERRUPTION_KINDS as readonly string[]).includes(kind)) {
    addIssue(ctx, where, `unknown interruption kind ${String(kind)}`);
    return undefined;
  }
  const message = typeof raw.message === "string" && raw.message !== "" ? raw.message : null;
  return { kind, message };
}

/** Reads the per-chat tool override and records its MCP server references. */
function chatToolsOf(
  ctx: ImportContext,
  where: string,
  chatId: string,
  workspaceId: string,
  row: Record<string, unknown>,
): { builtinToolSets: string[] | null; disabledBuiltinToolSets: string[] | null } {
  const tools = optObject(row, where, "tools");
  if (!tools) return { builtinToolSets: null, disabledBuiltinToolSets: null };
  for (const serverId of reqStringArray(tools, where, "mcpServers")) {
    if (ctx.mcpWorkspaces.get(serverId) !== workspaceId) {
      noteRepair(ctx, "chat MCP servers dropped (missing or foreign)");
      continue;
    }
    ctx.plan.chatMcpServers.push({ chatId, mcpServerId: serverId });
  }
  return {
    builtinToolSets: reqStringArray(tools, where, "builtinToolSets"),
    disabledBuiltinToolSets: optStringArray(tools, where, "disabledBuiltinToolSets") ?? [],
  };
}

/** Counts the drops attached to a chat row and resolves its Project (null when foreign/missing). */
function chatProjectOf(
  ctx: ImportContext,
  where: string,
  workspaceId: string,
  row: Record<string, unknown>,
): string | null {
  if (row.activeStream === true) {
    noteRepair(ctx, "chats generating at export time (streams cleared)");
  }
  if (row.agent !== undefined) {
    noteRepair(ctx, "ACP chats imported without Worker bindings");
  }
  const projectRaw = optString(row, where, "project");
  if (projectRaw !== undefined && ctx.projectWorkspaces.get(projectRaw) === workspaceId) {
    return projectRaw;
  }
  if (projectRaw !== undefined) {
    noteRepair(ctx, "chat projects nulled (missing or foreign)");
  }
  return null;
}

/**
 * Reads scope (absent means personal), the E2EE parent and the key epoch of a chat row.
 * Pre-E2EE chats have neither: a fresh parent id and epoch 1 are synthesized — release seals
 * custody content under whatever binding the imported row carries, and the first real key
 * epoch the client creates is epoch 1.
 */
function chatBinding(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
): { scope: (typeof CHAT_SCOPES)[number]; e2eeId: string; keyEpoch: number } | undefined {
  const scope = optString(row, where, "scope") ?? "personal";
  if (!(CHAT_SCOPES as readonly string[]).includes(scope)) {
    addIssue(ctx, where, `unknown chat scope ${scope}`);
    return undefined;
  }
  const keyEpochRaw = optNumber(row, where, "keyEpoch");
  if (keyEpochRaw !== undefined && (!Number.isInteger(keyEpochRaw) || keyEpochRaw < 1)) {
    addIssue(ctx, where, "keyEpoch must be a positive integer");
    return undefined;
  }
  const e2eeIdRaw = optString(row, where, "e2eeId");
  if (keyEpochRaw === undefined || e2eeIdRaw === undefined) {
    ctx.synthesizedKeyChats.add(String(row._id));
  }
  return {
    scope: scope as (typeof CHAT_SCOPES)[number],
    e2eeId: e2eeIdRaw ?? newId(),
    keyEpoch: keyEpochRaw ?? 1,
  };
}

const CHAT_WORKER_TOOLS = ["read", "edit", "create", "bash"] as const;

type ChatWorkerSelection = {
  workerId: string | null;
  workerDirectory: string | null;
  workerTools: ChatWorkerTool[] | null;
  workerGrant: ChatWorkerGrant | null;
};

const NO_WORKER_SELECTION: ChatWorkerSelection = {
  workerId: null,
  workerDirectory: null,
  workerTools: null,
  workerGrant: null,
};

/** Reads a chat's Worker selection; a selection naming an unimported Worker drops whole. */
function chatWorkerSelectionOf(
  ctx: ImportContext,
  where: string,
  workspaceId: string,
  row: Record<string, unknown>,
): ChatWorkerSelection | undefined {
  const selection = optObject(row, where, "worker");
  if (!selection) return NO_WORKER_SELECTION;
  const toolsRaw = selection.tools;
  if (!Array.isArray(toolsRaw) || toolsRaw.length > 4) {
    addIssue(ctx, where, "chat Worker tools must be an array of at most 4");
    return undefined;
  }
  const tools: ChatWorkerTool[] = [];
  for (const tool of toolsRaw) {
    if (typeof tool !== "string" || !(CHAT_WORKER_TOOLS as readonly string[]).includes(tool)) {
      addIssue(ctx, where, `unknown chat Worker tool ${String(tool)}`);
      return undefined;
    }
    tools.push(tool as ChatWorkerTool);
  }
  const workerRaw = optString(selection, where, "workerId");
  if (workerRaw !== undefined && ctx.workerWorkspaces.get(workerRaw) !== workspaceId) {
    noteRepair(ctx, "chat Worker selections dropped (worker missing or foreign)");
    return NO_WORKER_SELECTION;
  }
  let grant: ChatWorkerGrant | null = null;
  const grantRaw = optObject(selection, where, "grant");
  if (grantRaw) {
    const signature = grantRaw.signature;
    const issuedAt = grantRaw.issuedAt;
    const signerKeyId = grantRaw.signerKeyId;
    const grantTools = grantRaw.tools;
    if (
      !(signature instanceof Uint8Array) ||
      typeof issuedAt !== "number" ||
      !Number.isInteger(issuedAt) ||
      issuedAt < 1 ||
      typeof signerKeyId !== "string" ||
      !Array.isArray(grantTools) ||
      grantTools.length > 4 ||
      !grantTools.every(
        (tool) =>
          typeof tool === "string" && (CHAT_WORKER_TOOLS as readonly string[]).includes(tool),
      )
    ) {
      addIssue(ctx, where, "chat Worker grant is malformed");
      return undefined;
    }
    grant = {
      tools: grantTools as ChatWorkerTool[],
      issuedAt,
      signature: Buffer.from(signature).toString("base64url"),
      signerKeyId,
    };
  }
  return {
    workerId: workerRaw ?? null,
    workerDirectory: optString(selection, where, "directory") ?? null,
    workerTools: tools,
    workerGrant: grant,
  };
}

function mapChatRows(ctx: ImportContext): Set<string> {
  const imported = new Set<string>();
  for (const row of tableRows(ctx.data, "aisdk_chats")) {
    const where = rowWhere("aisdk_chats", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        addIssue(ctx, where, `creator ${userId} is not in the export`);
        return;
      }
      const binding = chatBinding(ctx, where, row);
      if (!binding) return;
      const { scope, e2eeId, keyEpoch } = binding;

      const sealedTitle = sealedField(ctx, where, row, "sealedTitle");
      if (sealedTitle === undefined) return;
      const sealedQueue = sealedField(ctx, where, row, "sealedQueue");
      if (sealedQueue === undefined) return;
      const interruption = chatInterruptionOf(ctx, where, row);
      if (interruption === undefined) return;
      chatCustodyPayload(ctx, where, workspaceId, userId, row._id, row, interruption.message);
      if (row.legacyContent !== undefined) {
        carryCustodyBox(
          ctx,
          where,
          {
            workspaceId,
            chatId: row._id,
            userId,
            tableName: "aisdk_chats",
            recordId: row._id,
          },
          asRecord(where, "legacyContent", row.legacyContent),
        );
      }
      const selection = chatWorkerSelectionOf(ctx, where, workspaceId, row);
      if (!selection) return;
      const projectId = chatProjectOf(ctx, where, workspaceId, row);

      const { builtinToolSets, disabledBuiltinToolSets } = chatToolsOf(
        ctx,
        where,
        row._id,
        workspaceId,
        row,
      );

      const pinnedAt = optNumber(row, where, "pinnedAt");
      const lastInteractionAt = optNumber(row, where, "lastInteractionAt");
      imported.add(row._id);
      ctx.plan.chats.push({
        id: row._id,
        workspaceId,
        userId,
        scope,
        projectId,
        e2eeId,
        keyEpoch,
        rekey: optBool(row, where, "rekey", false),
        sealedTitle: sealedTitle?.bytes ?? null,
        sealedTitleEpoch: sealedTitle?.epoch ?? null,
        sealedQueue: sealedQueue?.bytes ?? null,
        sealedQueueEpoch: sealedQueue?.epoch ?? null,
        pinnedAt: pinnedAt === undefined ? null : msDate(pinnedAt),
        lastInteractionAt:
          lastInteractionAt === undefined ? creationDate(row) : msDate(lastInteractionAt),
        activeStreamId: null,
        interruption: interruption.kind as "interrupted" | "failed" | "step_limit" | null,
        builtinToolSets,
        disabledBuiltinToolSets,
        workerId: selection.workerId,
        workerDirectory: selection.workerDirectory,
        workerTools: selection.workerTools,
        workerGrant: selection.workerGrant,
        createdAt: creationDate(row),
      });
    });
  }
  return imported;
}

function mapChatMembers(ctx: ImportContext, imported: ReadonlySet<string>): void {
  const memberKeys = new Set<string>();
  for (const row of tableRows(ctx.data, "chat_members")) {
    const where = rowWhere("chat_members", row);
    mapRow(ctx, where, () => {
      const chatId = reqString(row, where, "chat");
      if (!imported.has(chatId)) {
        addIssue(ctx, where, `chat ${chatId} is not imported`);
        return;
      }
      const meta = ctx.chatMeta.get(chatId);
      if (!meta) {
        addIssue(ctx, where, `chat ${chatId} has no workspace/creator in the export`);
        return;
      }
      const workspaceId = reqString(row, where, "workspace");
      if (workspaceId !== meta.workspaceId) {
        addIssue(ctx, where, "member row workspace does not match its chat");
        return;
      }
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        noteRepair(ctx, "chat members dropped (user missing)");
        return;
      }
      if (userId === meta.userId) {
        noteRepair(ctx, "chat members dropped (creator row)");
        return;
      }
      const key = `${chatId}\0${userId}`;
      if (memberKeys.has(key)) {
        addIssue(ctx, where, "duplicate chat member");
        return;
      }
      memberKeys.add(key);
      ctx.plan.chatMembers.push({ chatId, userId, workspaceId });
    });
  }
}

function mapCapsules(ctx: ImportContext, imported: ReadonlySet<string>): Set<string> {
  const capsules = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_capsules")) {
    const where = rowWhere("e2ee_capsules", row);
    mapRow(ctx, where, () => {
      const chatId = reqString(row, where, "chat");
      if (!imported.has(chatId)) {
        addIssue(ctx, where, `chat ${chatId} is not imported`);
        return;
      }
      const capsuleId = reqString(row, where, "capsuleId");
      const key = `${chatId}\0${capsuleId}`;
      if (capsules.has(key)) {
        addIssue(ctx, where, `duplicate capsule ${capsuleId}`);
        return;
      }
      capsules.add(key);
      ctx.plan.e2eeCapsules.push({
        id: row._id,
        chatId,
        capsuleId,
        chatEpoch: reqNumber(row, where, "chatEpoch"),
        capsule: toBuffer(reqBytes(row, where, "capsule")),
      });
    });
  }
  return capsules;
}

type MessageCustodyMeta = { workspaceId: string; userId: string } | undefined;

/** Carries a message row's custody box and plaintext payload; `true` when no native row follows. */
function carryMessageCustody(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
  chatId: string,
  meta: MessageCustodyMeta,
): boolean {
  const linkage = {
    workspaceId: meta?.workspaceId ?? null,
    chatId,
    userId: meta?.userId ?? null,
    tableName: "chat_messages",
    recordId: String(row._id),
  };
  if (row.legacyContent !== undefined) {
    carryCustodyBox(ctx, where, linkage, asRecord(where, "legacyContent", row.legacyContent));
    // A native sealed form beside the box imports too; release drops the redundant sidecar.
    if (row.message === undefined && row.sealed !== undefined) return false;
  }
  if (row.message === undefined) return row.legacyContent !== undefined;
  const position = reqNumber(row, where, "position");
  const revision = reqNumber(row, where, "revision");
  if (!Number.isInteger(position) || position < 0) {
    addIssue(ctx, where, "position must be a non-negative integer");
    return true;
  }
  addCustodyPayload(ctx, where, linkage, { message: row.message, position, revision });
  return true;
}

function mapChatMessages(
  ctx: ImportContext,
  imported: ReadonlySet<string>,
  capsules: ReadonlySet<string>,
): void {
  const positions = new Set<string>();
  for (const row of tableRows(ctx.data, "chat_messages")) {
    const where = rowWhere("chat_messages", row);
    mapRow(ctx, where, () => {
      const chatId = reqString(row, where, "chat");
      if (!imported.has(chatId)) {
        addIssue(ctx, where, `chat ${chatId} is not imported`);
        return;
      }
      if (carryMessageCustody(ctx, where, row, chatId, ctx.chatMeta.get(chatId))) return;
      const sealed = optObject(row, where, "sealed");
      if (!sealed) {
        addIssue(ctx, where, "message has no sealed envelope");
        return;
      }
      const capsuleId = sealed.capsuleId;
      if (typeof capsuleId !== "string") {
        addIssue(ctx, where, "sealed.capsuleId must be a string");
        return;
      }
      if (!(sealed.envelope instanceof Uint8Array)) {
        addIssue(ctx, where, "sealed.envelope must be bytes");
        return;
      }
      if (!capsules.has(`${chatId}\0${capsuleId}`)) {
        addIssue(ctx, where, `capsule ${capsuleId} is not in the export`);
        return;
      }
      const position = reqNumber(row, where, "position");
      if (!Number.isInteger(position) || position < 0) {
        addIssue(ctx, where, "position must be a non-negative integer");
        return;
      }
      const key = `${chatId}\0${position}`;
      if (positions.has(key)) {
        addIssue(ctx, where, `duplicate message at position ${position}`);
        return;
      }
      positions.add(key);
      const revision = reqNumber(row, where, "revision");
      ctx.plan.chatMessages.push({
        id: row._id,
        chatId,
        position,
        messageId: reqString(row, where, "messageId"),
        revision,
        capsuleId,
        envelope: toBuffer(sealed.envelope),
      });
    });
  }
}

function mapChatKeys(ctx: ImportContext, imported: ReadonlySet<string>): Set<string> {
  const keyEpochs = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_chat_keys")) {
    const where = rowWhere("e2ee_chat_keys", row);
    mapRow(ctx, where, () => {
      const chatId = reqString(row, where, "chat");
      if (!imported.has(chatId)) {
        addIssue(ctx, where, `chat ${chatId} is not imported`);
        return;
      }
      const meta = ctx.chatMeta.get(chatId);
      if (!meta) {
        addIssue(ctx, where, `chat ${chatId} has no workspace/creator in the export`);
        return;
      }
      const workspaceId = reqString(row, where, "workspace");
      if (workspaceId !== meta.workspaceId) {
        addIssue(ctx, where, "chat key workspace does not match its chat");
        return;
      }
      const epoch = reqNumber(row, where, "epoch");
      if (!Number.isInteger(epoch) || epoch < 1) {
        addIssue(ctx, where, "epoch must be a positive integer");
        return;
      }
      const key = `${chatId}\0${epoch}`;
      if (keyEpochs.has(key)) {
        addIssue(ctx, where, `duplicate chat key epoch ${epoch}`);
        return;
      }
      const signerUserId = optString(row, where, "signerUserId");
      const signerKeyId = optString(row, where, "signerKeyId");
      const signature = optBytes(row, where, "signature");
      const bindingSignature = optBytes(row, where, "bindingSignature");
      const unsigned = (v: unknown) => v === undefined;
      if (
        unsigned(signature) !== unsigned(signerKeyId) ||
        unsigned(signature) !== unsigned(signerUserId) ||
        (!unsigned(bindingSignature) && unsigned(signature))
      ) {
        addIssue(ctx, where, "signer fields are inconsistent");
        return;
      }
      keyEpochs.add(key);
      ctx.plan.e2eeChatKeys.push({
        id: row._id,
        chatId,
        epoch,
        keyId: reqString(row, where, "keyId"),
        suite: reqNumber(row, where, "suite"),
        publicKey: toBuffer(reqBytes(row, where, "publicKey")),
        signerUserId: signerUserId ?? null,
        signerKeyId: signerKeyId ?? null,
        signature: signature === undefined ? null : toBuffer(signature),
        bindingSignature: bindingSignature === undefined ? null : toBuffer(bindingSignature),
        bindingMembers: optStringArray(row, where, "bindingMembers") ?? null,
        createdAt: msDate(reqNumber(row, where, "createdAt")),
      });
    });
  }
  return keyEpochs;
}

function mapChatWraps(
  ctx: ImportContext,
  imported: ReadonlySet<string>,
  keyEpochs: ReadonlySet<string>,
): Set<string> {
  const wrapKeys = new Set<string>();
  const covered = new Set<string>();
  for (const row of tableRows(ctx.data, "e2ee_chat_key_wraps")) {
    const where = rowWhere("e2ee_chat_key_wraps", row);
    mapRow(ctx, where, () => {
      const chatId = reqString(row, where, "chat");
      if (!imported.has(chatId)) {
        addIssue(ctx, where, `chat ${chatId} is not imported`);
        return;
      }
      const meta = ctx.chatMeta.get(chatId);
      if (!meta) {
        addIssue(ctx, where, `chat ${chatId} has no workspace/creator in the export`);
        return;
      }
      const workspaceId = reqString(row, where, "workspace");
      if (workspaceId !== meta.workspaceId) {
        addIssue(ctx, where, "wrap workspace does not match its chat");
        return;
      }
      const chatEpoch = reqNumber(row, where, "chatEpoch");
      if (!keyEpochs.has(`${chatId}\0${chatEpoch}`)) {
        addIssue(ctx, where, `wrap for missing chat key epoch ${chatEpoch}`);
        return;
      }
      const recipient = reqString(row, where, "recipient");
      if (!(WRAP_RECIPIENTS as readonly string[]).includes(recipient)) {
        addIssue(ctx, where, `unknown wrap recipient ${recipient}`);
        return;
      }
      const recipientKeyId = reqString(row, where, "recipientKeyId");
      const key = `${chatId}\0${chatEpoch}\0${recipientKeyId}`;
      if (wrapKeys.has(key)) {
        addIssue(ctx, where, "duplicate chat key wrap");
        return;
      }
      let userId: string | null = null;
      let workspaceEpoch: number | null = null;
      if (recipient === "identity") {
        const identityUser = reqString(row, where, "userId");
        if (!ctx.userIds.has(identityUser)) {
          noteRepair(ctx, "chat key wraps dropped (user missing)");
          return;
        }
        userId = identityUser;
      } else {
        workspaceEpoch = reqNumber(row, where, "workspaceEpoch");
      }
      wrapKeys.add(key);
      covered.add(`${chatId}\0${chatEpoch}`);
      ctx.plan.e2eeChatKeyWraps.push({
        id: row._id,
        chatId,
        workspaceId,
        chatEpoch,
        recipient: recipient as (typeof WRAP_RECIPIENTS)[number],
        userId,
        workspaceEpoch,
        recipientKeyId,
        sealed: toBuffer(reqBytes(row, where, "sealed")),
      });
    });
  }
  return covered;
}

/** Chats, their members, capsules, sealed messages and chat keys/wraps, in FK order. */
export function mapChats(ctx: ImportContext): void {
  const imported = mapChatRows(ctx);
  mapChatMembers(ctx, imported);
  const capsules = mapCapsules(ctx, imported);
  mapChatMessages(ctx, imported, capsules);
  const keyEpochs = mapChatKeys(ctx, imported);
  const covered = mapChatWraps(ctx, imported, keyEpochs);
  // Epoch currency and wrap coverage: every chat's current epoch must have a key row, and
  // every key epoch must have at least one wrap or nobody can decrypt that epoch. Chats whose
  // content still sits in custody legitimately have no key row yet — release creates the epoch.
  const custodyChats = new Set<string>([
    ...ctx.plan.legacyCustody
      .filter((row) => row.tableName === "aisdk_chats")
      .map((row) => row.recordId),
    ...ctx.plan.custodyPayloads
      .filter((row) => row.tableName === "aisdk_chats")
      .map((row) => row.recordId),
  ]);
  for (const chat of ctx.plan.chats) {
    if (custodyChats.has(chat.id) || ctx.synthesizedKeyChats.has(chat.id)) continue;
    if (!keyEpochs.has(`${chat.id}\0${chat.keyEpoch}`)) {
      addIssue(ctx, `aisdk_chats:${chat.id}`, `chat keyEpoch ${chat.keyEpoch} has no key row`);
    }
  }
  for (const keyEpoch of keyEpochs) {
    if (!covered.has(keyEpoch)) {
      const [chatId, epoch] = keyEpoch.split("\0");
      addIssue(ctx, `e2ee_chat_keys:${chatId}`, `chat key epoch ${epoch} has no wrap`);
    }
  }
}

/**
 * Reads one stored file from the export and verifies it against the `_storage` metadata
 * (size and SHA-256). Returns `undefined` (with a refusal recorded) when the file is absent
 * or corrupt — an export taken without `--include-file-storage` lands here.
 */
export function storageBytesVerified(
  ctx: ImportContext,
  where: string,
  storageId: string,
): Uint8Array | undefined {
  const bytes = ctx.data.storage.get(storageId);
  if (bytes === undefined) {
    addIssue(
      ctx,
      where,
      "stored file is missing from the export; re-export with --include-file-storage",
    );
    return undefined;
  }
  const meta = ctx.data.storageMeta.get(storageId);
  if (meta?.size !== undefined && meta.size !== bytes.byteLength) {
    addIssue(ctx, where, "stored file size does not match the export metadata");
    return undefined;
  }
  if (meta?.sha256 !== undefined) {
    const expected = Buffer.from(decodeBase64(meta.sha256)).toString("hex");
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (expected !== actual) {
      addIssue(ctx, where, "stored file checksum does not match the export metadata");
      return undefined;
    }
  }
  return bytes;
}

type FileIdentity = {
  workspaceId: string;
  userId: string;
  fileId: string;
  capsule: Uint8Array;
  chatEpoch: number;
  e2eeParent: string;
  mediaType: string;
};

/** Whether two `chat_files` rows describe the same stored envelope. */
function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.userId === b.userId &&
    a.fileId === b.fileId &&
    a.e2eeParent === b.e2eeParent &&
    a.chatEpoch === b.chatEpoch &&
    a.mediaType === b.mediaType &&
    toBuffer(a.capsule).equals(toBuffer(b.capsule))
  );
}

type FileGroup = {
  workspaceId: string;
  userId: string;
  fileId: string;
  capsule: Uint8Array;
  chatEpoch: number;
  e2eeParent: string;
  mediaType: string;
  createdAt: Date;
  chats: Set<string>;
};

export function mapFiles(ctx: ImportContext): void {
  const groups = new Map<string, FileGroup>();
  for (const row of tableRows(ctx.data, "chat_files")) {
    const where = rowWhere("chat_files", row);
    mapRow(ctx, where, () => {
      const workspaceId = reqString(row, where, "workspace");
      if (!ctx.workspaceOwners.has(workspaceId)) {
        addIssue(ctx, where, `workspace ${workspaceId} is not in the export`);
        return;
      }
      const userId = reqString(row, where, "userId");
      if (!ctx.userIds.has(userId)) {
        addIssue(ctx, where, `uploader ${userId} is not in the export`);
        return;
      }
      const storageId = optString(row, where, "storageId");
      if (storageId === undefined) {
        addIssue(ctx, where, "file has no storage id (export with --include-file-storage)");
        return;
      }
      if (row.legacyContent !== undefined) {
        carryCustodyBox(
          ctx,
          where,
          {
            workspaceId,
            chatId: optString(row, where, "chat") ?? null,
            userId,
            tableName: "chat_files",
            recordId: row._id,
          },
          asRecord(where, "legacyContent", row.legacyContent),
        );
        return;
      }
      const fileId = optString(row, where, "fileId");
      const e2eeParent = optString(row, where, "e2eeParent");
      const chatEpoch = optNumber(row, where, "chatEpoch");
      const capsule = row.capsule instanceof Uint8Array ? row.capsule : undefined;
      if (
        fileId === undefined ||
        e2eeParent === undefined ||
        chatEpoch === undefined ||
        capsule === undefined
      ) {
        addIssue(ctx, where, "file is not an encrypted upload");
        return;
      }
      const mediaType = reqString(row, where, "mediaType");
      let chatId: string | undefined;
      const chatRaw = optString(row, where, "chat");
      if (chatRaw !== undefined) {
        const meta = ctx.chatMeta.get(chatRaw);
        if (meta !== undefined && meta.workspaceId === workspaceId) {
          chatId = chatRaw;
        } else {
          noteRepair(ctx, "file references dropped (chat missing or foreign)");
        }
      }

      const existing = groups.get(storageId);
      if (existing) {
        const candidate = {
          workspaceId,
          userId,
          fileId,
          capsule,
          chatEpoch,
          e2eeParent,
          mediaType,
        };
        if (!sameFile(existing, candidate)) {
          addIssue(ctx, where, `storage ${storageId} is claimed by inconsistent file rows`);
          return;
        }
        if (chatId) existing.chats.add(chatId);
        const created = creationDate(row);
        if (created.getTime() < existing.createdAt.getTime()) existing.createdAt = created;
        return;
      }
      groups.set(storageId, {
        workspaceId,
        userId,
        fileId,
        capsule,
        chatEpoch,
        e2eeParent,
        mediaType,
        createdAt: creationDate(row),
        chats: new Set(chatId ? [chatId] : []),
      });
    });
  }

  for (const [storageId, group] of groups) {
    const where = `chat_files:${storageId}`;
    const bytes = storageBytesVerified(ctx, where, storageId);
    if (bytes === undefined) continue;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.byteLength > MAX_ENCRYPTED_FILE_BYTES) {
      addIssue(ctx, where, "stored file exceeds the attachment size cap");
      continue;
    }
    let contentType = group.mediaType.toLowerCase();
    if (!MEDIA_TYPE_PATTERN.test(contentType)) {
      noteRepair(ctx, "file content types replaced (invalid declared type)");
      contentType = "application/octet-stream";
    }
    ctx.plan.files.push({
      id: storageId,
      uploaderId: group.userId,
      workspaceId: group.workspaceId,
      size: bytes.byteLength,
      contentType,
      sha256,
      e2eeFileId: group.fileId,
      e2eeParent: group.e2eeParent,
      capsule: toBuffer(group.capsule),
      chatEpoch: group.chatEpoch,
      createdAt: group.createdAt,
    });
    ctx.plan.blobsToWrite.push({ id: storageId, bytes });
    for (const chatId of group.chats) {
      ctx.plan.chatFiles.push({ chatId, fileId: storageId });
    }
  }
}
