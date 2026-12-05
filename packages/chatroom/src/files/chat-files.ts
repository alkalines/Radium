import { TRPCError } from "@trpc/server";
import type { ModelMessage } from "ai";
import { decodeExactBytes } from "contracts/e2ee/account";
import {
  FILE_FRAGMENT_PREFIX,
  FILE_ID_BYTES,
  FILE_OBJECT_KEY_BYTES,
  MAX_CHAT_FILES,
} from "contracts/files";
import { and, count, eq, exists, inArray, or, sql } from "drizzle-orm";
import { openSym } from "radium-crypto";

import { chats } from "platform/db/schema/chats";
import { chatFiles, files } from "platform/db/schema/files";
import type { Blobs } from "platform/ports/blobs";
import type { Database } from "platform/ports/types";
import { readableChats } from "platform/files/policy";
import { readFileBytes } from "platform/files/store";

/*
 * Attachments appear in plaintext message parts as `/api/files/<id>#rf1.<fileId>.<e2eeParent>.<key>`
 * (documented at `encryptedFileUrl` in `contracts/files`). The turn and the chat writes that
 * receive such parts read the server file id from the path and, for the model, the object key from
 * the fragment. Nothing here logs or persists the key.
 */

const FILES_PATH = "/api/files/";
/**
 * Path of a legacy Convex storage URL (`<origin>/api/storage/<id>`). The importer keeps the
 * Convex storage id as the file id, so attachments sealed inside pre-cutover messages still
 * resolve after the Convex site is gone.
 */
const STORAGE_PATH = "/api/storage/";
/** Scheme and authority of an absolute `http(s)` URL. */
const ORIGIN_PATTERN = /^https?:\/\/[^/?#]+/;

const invalidAttachment = () =>
  new TRPCError({ code: "BAD_REQUEST", message: "Invalid attachment." });

export type StoredFileUrl = {
  /** The server's file id (blob key). */
  id: string;
  /** AAD record and parent the bytes were sealed under. */
  fileId: string;
  e2eeParent: string;
  /** The object key; the caller zeroes it after use. */
  objectKey: Uint8Array;
};

/**
 * Reads a stored-file URL: `null` when `url` is not one of this app's file URLs (inline data,
 * other paths), otherwise its parts. A URL under `/api/files/` — or a legacy Convex storage URL
 * under `/api/storage/` from an imported deployment — with anything but a single id segment and
 * a well-formed `#rf1.` fragment is refused (`BAD_REQUEST`), never skipped: a skipped
 * attachment would silently reach a provider as a dead URL. Relative URLs always count; absolute
 * `/api/files/` ones count for `origin` when given (the site origin, no path) and for any origin
 * otherwise, which is safe because the id is only ever looked up in this server's own store.
 */
/** The stored-file path prefix of `rest` (`/api/files/` or legacy `/api/storage/`), if any. */
function storedFilePrefix(rest: string): string | null {
  if (rest.startsWith(FILES_PATH)) return FILES_PATH;
  if (rest.startsWith(STORAGE_PATH)) return STORAGE_PATH;
  return null;
}

export function parseStoredFileUrl(url: string, origin?: string): StoredFileUrl | null {
  let rest = url;
  let absolute: string | undefined;
  if (!url.startsWith("/")) {
    absolute = ORIGIN_PATTERN.exec(url)?.[0];
    if (absolute === undefined) return null;
    rest = url.slice(absolute.length);
  }
  const prefix = storedFilePrefix(rest);
  if (prefix === null) return null;
  // Absolute current uploads are restricted to the site origin; legacy storage URLs are waived
  // (the Convex origin is gone after cutover and the id is only looked up in this server's own
  // store, workspace-filtered by callers).
  if (
    prefix === FILES_PATH &&
    absolute !== undefined &&
    origin !== undefined &&
    absolute !== origin
  ) {
    return null;
  }
  rest = rest.slice(prefix.length);

  const hash = rest.indexOf("#");
  if (hash === -1) throw invalidAttachment();
  const id = rest.slice(0, hash);
  const [version, fileId, e2eeParent, key, ...extra] = rest.slice(hash + 1).split(".");
  if (
    id === "" ||
    /[/?%]/.test(id) ||
    `${version}.` !== FILE_FRAGMENT_PREFIX ||
    extra.length > 0 ||
    fileId === undefined ||
    e2eeParent === undefined ||
    key === undefined ||
    decodeExactBytes(fileId, FILE_ID_BYTES) === null ||
    decodeExactBytes(e2eeParent, FILE_ID_BYTES) === null
  ) {
    throw invalidAttachment();
  }
  const objectKey = decodeExactBytes(key, FILE_OBJECT_KEY_BYTES);
  if (objectKey === null) throw invalidAttachment();
  return { id, fileId, e2eeParent, objectKey };
}

/**
 * Server file ids of the stored-file parts among AI SDK UI messages (`type: "file"` with a
 * `url`), deduplicated in order of appearance. Malformed stored-file URLs are refused (see
 * {@link parseStoredFileUrl}).
 */
export function storedFileIds(
  messages: ReadonlyArray<{ parts: readonly unknown[] }>,
  origin?: string,
): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (typeof part !== "object" || part === null) continue;
      if (!("type" in part) || part.type !== "file") continue;
      if (!("url" in part) || typeof part.url !== "string") continue;
      const parsed = parseStoredFileUrl(part.url, origin);
      if (parsed === null) continue;
      parsed.objectKey.fill(0);
      ids.add(parsed.id);
    }
  }
  return [...ids];
}

/**
 * Gives chat `chatId` a reference to each of `fileIds`, in one statement: only files of
 * `workspaceId` that are the caller's pending uploads or are already referenced by a chat the
 * caller can read (a fork or a reused attachment) qualify. Already linked files are left alone, so
 * retries and overlapping turns are harmless. Any id that does not qualify (unknown, another
 * workspace, someone else's upload) fails the whole call with `NOT_FOUND` and rolls the caller's
 * transaction back. The qualifying files are locked `FOR KEY SHARE`, so `files:sweep` cannot
 * delete one between the check and the reference.
 *
 * `userId` is the server-derived caller, already authorized for `workspaceId` and the chat
 * (workspace procedures and `authorizeChat` do that); only chat-level readability is decided here.
 */
export async function linkChatFiles(
  tx: Database,
  input: {
    chatId: string;
    workspaceId: string;
    userId: string;
    fileIds: readonly string[];
  },
): Promise<void> {
  const ids = [...new Set(input.fileIds)];
  if (ids.length === 0) return;
  if (ids.length > MAX_CHAT_FILES) throw invalidAttachment();

  const referencedByReadable = tx
    .select({ one: sql`1` })
    .from(chatFiles)
    .innerJoin(chats, eq(chats.id, chatFiles.chatId))
    .where(and(eq(chatFiles.fileId, files.id), readableChats(tx, input.userId)));

  await tx
    .insert(chatFiles)
    .select(
      tx
        .select({
          chatId: sql<string>`${input.chatId}::text`.as("chat_id"),
          fileId: sql<string>`${files.id}`.as("file_id"),
        })
        .from(files)
        .where(
          and(
            inArray(files.id, ids),
            eq(files.workspaceId, input.workspaceId),
            or(eq(files.uploaderId, input.userId), exists(referencedByReadable)),
          ),
        )
        .for("key share"),
    )
    .onConflictDoNothing();

  const [linked] = await tx
    .select({ n: count() })
    .from(chatFiles)
    .where(and(eq(chatFiles.chatId, input.chatId), inArray(chatFiles.fileId, ids)));
  if (linked?.n !== ids.length) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Attachment not found." });
  }
}

/** The URL of a model file or image part that still points at a URL, as AI SDK converts UI parts. */
function partUrl(part: { type: string }): string | null {
  if (part.type === "image" && "image" in part && part.image instanceof URL) return part.image.href;
  if (part.type !== "file" || !("data" in part)) return null;
  const { data } = part;
  if (data instanceof URL) return data.href;
  if (typeof data === "object" && data !== null && "type" in data && data.type === "url") {
    return "url" in data && data.url instanceof URL ? data.url.href : null;
  }
  return null;
}

/**
 * Replaces stored-file URL parts of `messages` (this workspace's `/api/files/<id>#rf1…` URLs, see
 * `encryptedFileUrl`) with the decrypted bytes, for this request's model input only: providers
 * could not fetch the app's URLs, and the object key never leaves the request. URLs that are not
 * stored files pass through. Fails closed: a malformed fragment, a file that is missing, of
 * another workspace or without its blob, and bytes that do not open under the fragment's key
 * (AAD `chat_files`/`bytes` bound to the fragment's parent and file id) all throw, and the thrown
 * errors never carry the key. `origin` optionally restricts absolute URLs to the site origin.
 */
export async function inlineStoredFiles(
  ports: { db: Database; blobs: Blobs },
  workspaceId: string,
  messages: ModelMessage[],
  origin?: string,
): Promise<ModelMessage[]> {
  const references = new Map<string, StoredFileUrl>();
  try {
    for (const message of messages) {
      if (typeof message.content === "string") continue;
      for (const part of message.content) {
        const url = partUrl(part);
        if (url === null || references.has(url)) continue;
        const parsed = parseStoredFileUrl(url, origin);
        if (parsed !== null) references.set(url, parsed);
      }
    }
    if (references.size === 0) return messages;

    const ids = [...new Set([...references.values()].map(({ id }) => id))];
    const rows = await ports.db
      .select({ id: files.id })
      .from(files)
      .where(and(eq(files.workspaceId, workspaceId), inArray(files.id, ids)));
    if (rows.length !== ids.length) throw new Error("Encrypted attachment unavailable");

    const bytesByUrl = new Map<string, Uint8Array>();
    for (const [url, reference] of references) {
      const envelope = await readFileBytes(ports.blobs, reference);
      if (envelope === null) throw new Error("Encrypted attachment unavailable");
      bytesByUrl.set(
        url,
        await openSym({
          key: reference.objectKey,
          envelope,
          pad: "content",
          aad: {
            workspace: workspaceId,
            table: "chat_files",
            parent: reference.e2eeParent,
            record: reference.fileId,
            field: "bytes",
          },
        }).catch(() => {
          throw new Error("Encrypted attachment cannot be opened");
        }),
      );
    }

    return messages.map((message) => {
      if (typeof message.content === "string") return message;
      const content = message.content.map((part) => {
        const url = partUrl(part);
        const bytes = url === null ? undefined : bytesByUrl.get(url);
        if (bytes === undefined) return part;
        return part.type === "image"
          ? { ...part, image: bytes }
          : { ...part, data: { type: "data" as const, data: bytes } };
      });
      return { ...message, content } as ModelMessage;
    });
  } finally {
    for (const { objectKey } of references.values()) objectKey.fill(0);
  }
}
