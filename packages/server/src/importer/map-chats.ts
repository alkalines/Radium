import { createHash } from "node:crypto";

import { MEDIA_TYPE_PATTERN, MAX_ENCRYPTED_FILE_BYTES } from "contracts/files";

import { toBuffer } from "platform/db/bytes";
import {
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
import { addIssue, mapRow, noteRepair, type ImportContext } from "./plan";

/**
 * MCP servers, chats with their members, capsules, sealed messages and chat keys, and chat
 * attachments. Only native sealed content imports: plaintext titles, embedded histories, queues
 * and keyless chats refuse (post-cutover exports have none), as do plaintext file rows. Worker
 * selections and ACP bindings are dropped and counted (Workers re-enroll). Attachments keep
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

/** Refuses plaintext remnants that the new schema cannot carry; `true` when the row is skipped. */
function chatHasPlaintext(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
): boolean {
  if (typeof row.title === "string" && row.title !== "") {
    addIssue(ctx, where, "plaintext title present (finish the E2EE cutover on Convex first)");
    return true;
  }
  if (typeof row.emoji === "string" && row.emoji !== "") {
    addIssue(ctx, where, "plaintext emoji present (finish the E2EE cutover on Convex first)");
    return true;
  }
  if (Array.isArray(row.messages) && row.messages.length > 0) {
    addIssue(ctx, where, "embedded plaintext history present");
    return true;
  }
  if (row.messages_queue !== undefined && row.messages_queue !== null) {
    addIssue(ctx, where, "plaintext queued prompt present");
    return true;
  }
  if (Array.isArray(row.chat_completions) && row.chat_completions.length > 0) {
    noteRepair(ctx, "chats' deprecated completion lists dropped");
  }
  if (row.balance !== undefined) {
    noteRepair(ctx, "chats' legacy balance pointers dropped");
  }
  return false;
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

/** Reads the interruption kind; a non-empty message is legacy plaintext and refuses the row. */
function chatInterruptionOf(
  ctx: ImportContext,
  where: string,
  row: Record<string, unknown>,
): string | null | undefined {
  const raw = optObject(row, where, "interruption");
  if (!raw) return null;
  const kind = raw.kind;
  if (typeof kind !== "string" || !(INTERRUPTION_KINDS as readonly string[]).includes(kind)) {
    addIssue(ctx, where, `unknown interruption kind ${String(kind)}`);
    return undefined;
  }
  if (typeof raw.message === "string" && raw.message !== "") {
    addIssue(ctx, where, "plaintext interruption message present");
    return undefined;
  }
  return kind;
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
  if (row.worker !== undefined) {
    noteRepair(ctx, "chat Worker selections dropped (re-enrollment)");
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

/** Reads scope (absent means personal), the E2EE parent and the key epoch of a chat row. */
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
  const keyEpoch = reqNumber(row, where, "keyEpoch");
  if (!Number.isInteger(keyEpoch) || keyEpoch < 1) {
    addIssue(ctx, where, "keyEpoch must be a positive integer");
    return undefined;
  }
  return {
    scope: scope as (typeof CHAT_SCOPES)[number],
    e2eeId: reqString(row, where, "e2eeId"),
    keyEpoch,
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

      if (chatHasPlaintext(ctx, where, row)) return;

      const sealedTitle = sealedField(ctx, where, row, "sealedTitle");
      if (sealedTitle === undefined) return;
      const sealedQueue = sealedField(ctx, where, row, "sealedQueue");
      if (sealedQueue === undefined) return;
      const interruption = chatInterruptionOf(ctx, where, row);
      if (interruption === undefined) return;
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
        interruption: interruption as "interrupted" | "failed" | "step_limit" | null,
        builtinToolSets,
        disabledBuiltinToolSets,
        workerId: null,
        workerDirectory: null,
        workerTools: null,
        workerGrant: null,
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
      if (row.message !== undefined) {
        addIssue(ctx, where, "plaintext message present (finish the E2EE cutover on Convex first)");
        return;
      }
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
): void {
  const wrapKeys = new Set<string>();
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
}

/** Chats, their members, capsules, sealed messages and chat keys/wraps, in FK order. */
export function mapChats(ctx: ImportContext): void {
  const imported = mapChatRows(ctx);
  mapChatMembers(ctx, imported);
  const capsules = mapCapsules(ctx, imported);
  mapChatMessages(ctx, imported, capsules);
  const keyEpochs = mapChatKeys(ctx, imported);
  mapChatWraps(ctx, imported, keyEpochs);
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
