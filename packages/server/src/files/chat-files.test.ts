import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { encryptedFileUrl } from "contracts/files";
import { eq, inArray } from "drizzle-orm";
import type { ModelMessage } from "ai";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, toBase64Url } from "radium-crypto";

import { newId } from "platform/db/id";
import { chatFiles, files } from "platform/db/schema/files";
import { chats } from "platform/db/schema/chats";
import { workspaceMembers, workspaces } from "platform/db/schema/workspaces";
import { createBunPorts } from "platform/ports/bun";
import type { Ports } from "platform/ports/types";
import { createTestUser } from "../test/auth";
import { migrateTestDatabase } from "../test/database";
import { testEnv } from "../test/services";
import { insertChatRow, sealFile } from "./fixtures";
import {
  inlineStoredFiles,
  linkChatFiles,
  parseStoredFileUrl,
  storedFileIds,
} from "chatroom/files/chat-files";
import { PENDING_UPLOAD_TTL_MS, sweepFiles } from "chatroom/files/sweep";
import { saveFile } from "platform/files/store";

const ORIGIN = "https://radium.test";

describe("chat file references", () => {
  let ports: Ports;
  let dir: string;
  let owner: { id: string };
  let member: { id: string };
  let other: { id: string };
  let workspace: string;
  let otherWorkspace: string;

  /** A file row with real sealed bytes, as `files.upload` stores it. */
  async function stored(
    uploader: { id: string },
    workspaceId = workspace,
    plaintext = new Uint8Array([9, 8, 7]),
  ) {
    const sealed = await sealFile(workspaceId, plaintext);
    const saved = await saveFile(ports, {
      workspaceId,
      uploaderId: uploader.id,
      fields: sealed.fields,
      bytes: sealed.envelope,
    });
    return { ...saved, sealed };
  }

  const link = (chat: { id: string }, userId: string, fileIds: string[], workspaceId = workspace) =>
    ports.db.transaction((tx) =>
      linkChatFiles(tx, { chatId: chat.id, workspaceId, userId, fileIds }),
    );

  const referencesOf = async (fileId: string) =>
    (await ports.db.select().from(chatFiles).where(eq(chatFiles.fileId, fileId))).map(
      (row) => row.chatId,
    );

  const age = (ids: string[]) =>
    ports.db
      .update(files)
      .set({ createdAt: new Date(Date.now() - PENDING_UPLOAD_TTL_MS - 60_000) })
      .where(inArray(files.id, ids));

  beforeAll(async () => {
    await migrateTestDatabase();
    dir = await mkdtemp(join(tmpdir(), "radium-refs-test-"));
    ports = await createBunPorts({ ...testEnv, BLOBS_DRIVER: "fs", BLOBS_DIR: dir });
    [owner, member, other] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);

    workspace = newId();
    otherWorkspace = newId();
    await ports.db.insert(workspaces).values([
      { id: workspace, ownerId: owner.id },
      { id: otherWorkspace, ownerId: other.id },
    ]);
    await ports.db
      .insert(workspaceMembers)
      .values({ id: newId(), workspaceId: workspace, userId: member.id });
  });

  afterAll(async () => {
    await ports.close();
    await rm(dir, { recursive: true, force: true });
  });

  describe("stored file URLs", () => {
    const fragment = {
      fileId: toBase64Url(randomBytes(16)),
      e2eeParent: toBase64Url(randomBytes(16)),
      objectKey: randomBytes(32),
    };

    test("storedFileIds reads relative and same-origin URLs of file parts, deduplicated", () => {
      const a = encryptedFileUrl("file-a", fragment);
      const b = `${ORIGIN}${encryptedFileUrl("file-b", fragment)}`;
      const ids = storedFileIds(
        [
          {
            parts: [
              { type: "text", text: a },
              { type: "file", url: a, mediaType: "image/png" },
              { type: "file", url: b, mediaType: "image/png" },
              { type: "file", url: a, mediaType: "image/png" },
              { type: "file", url: "https://elsewhere.test/pic.png" },
              { type: "file", url: "data:text/plain;base64,AAAA" },
              {
                type: "file",
                url: `https://elsewhere.test${encryptedFileUrl("file-c", fragment)}`,
              },
              { type: "reasoning", text: "x" },
            ],
          },
        ],
        ORIGIN,
      );
      expect(ids).toEqual(["file-a", "file-b"]);
    });

    test("legacy Convex storage URLs resolve to the imported file id on any origin", () => {
      // Attachments sealed before the cutover carry Convex storage URLs; the importer keeps the
      // storage id as the file id, so the legacy path shape reads the same id.
      const frag = `#rf1.${fragment.fileId}.${fragment.e2eeParent}.${toBase64Url(fragment.objectKey)}`;
      const legacy = `https://tidy.convex.site/api/storage/storage123${frag}`;
      expect(storedFileIds([{ parts: [{ type: "file", url: legacy }] }], ORIGIN)).toEqual([
        "storage123",
      ]);
      expect(parseStoredFileUrl(`/api/storage/storage123${frag}`, ORIGIN)?.id).toBe("storage123");
      // The current path stays restricted to the site origin.
      expect(
        parseStoredFileUrl(`https://elsewhere.test/api/files/file-a${frag}`, ORIGIN),
      ).toBeNull();
    });

    test("a stored-file URL with a missing or malformed fragment is refused, never skipped", () => {
      const key = toBase64Url(randomBytes(32));
      const good = encryptedFileUrl("file-a", fragment);
      const malformed = [
        "/api/files/file-a",
        "/api/files/file-a#",
        `/api/files/file-a#rf2.${fragment.fileId}.${fragment.e2eeParent}.${key}`,
        `/api/files/file-a#rf1.${fragment.fileId}.${fragment.e2eeParent}`,
        `/api/files/file-a#rf1.${fragment.fileId}.${fragment.e2eeParent}.${key}.extra`,
        `/api/files/file-a#rf1.short.${fragment.e2eeParent}.${key}`,
        `/api/files/file-a#rf1.${fragment.fileId}.${fragment.e2eeParent}.${key.slice(1)}`,
        `/api/files/file-a?x=1#${good.split("#")[1]}`,
        `/api/files//x#${good.split("#")[1]}`,
      ];
      for (const url of malformed) {
        expect(() => parseStoredFileUrl(url, ORIGIN)).toThrow("Invalid attachment");
        expect(() => storedFileIds([{ parts: [{ type: "file", url }] }], ORIGIN)).toThrow();
      }
    });
  });

  describe("linkChatFiles", () => {
    test("links the caller's pending uploads idempotently", async () => {
      const chat = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "personal",
      });
      const a = await stored(member);
      const b = await stored(member);

      await link(chat, member.id, [a.id, b.id, a.id]);
      await link(chat, member.id, [a.id]);
      await link(chat, member.id, []);
      expect(await referencesOf(a.id)).toEqual([chat.id]);
      expect(await referencesOf(b.id)).toEqual([chat.id]);
    });

    test("refuses another user's pending upload, another workspace's file and unknown ids, linking nothing", async () => {
      const chat = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "personal",
      });
      const mine = await stored(member);
      const theirs = await stored(owner);
      const foreign = await stored(member, workspace);
      const elsewhere = await stored(other, otherWorkspace);

      for (const ids of [[theirs.id], [elsewhere.id], [newId()], [mine.id, elsewhere.id]]) {
        await expect(link(chat, member.id, ids)).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      // Even the caller's own upload cannot cross workspaces.
      const crossChat = await insertChatRow(ports.db, {
        workspaceId: otherWorkspace,
        userId: other.id,
        scope: "personal",
      });
      await expect(link(crossChat, other.id, [foreign.id], otherWorkspace)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });

      expect(
        await ports.db.select().from(chatFiles).where(eq(chatFiles.chatId, chat.id)),
      ).toHaveLength(0);
    });

    test("a file a chat references can be reused by a fork of someone who reads that chat, and by nobody else", async () => {
      const source = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "personal",
      });
      const file = await stored(member);
      await link(source, member.id, [file.id]);

      // The owner cannot read the member's personal chat, so cannot attach its file.
      const ownersChat = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: owner.id,
        scope: "personal",
      });
      await expect(link(ownersChat, owner.id, [file.id])).rejects.toMatchObject({
        code: "NOT_FOUND",
      });

      // The member forks into a new chat; both chats now reference the file.
      const fork = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "workspace",
      });
      await link(fork, member.id, [file.id]);
      expect((await referencesOf(file.id)).sort()).toEqual([source.id, fork.id].sort());

      // A workspace chat is readable by the owner, who may now reuse the file too.
      await link(ownersChat, owner.id, [file.id]);
      expect(await referencesOf(file.id)).toContain(ownersChat.id);
    });

    test("references cascade with the chat and with the file", async () => {
      const chat = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "personal",
      });
      const kept = await stored(member);
      const gone = await stored(member);
      await link(chat, member.id, [kept.id, gone.id]);

      await ports.db.delete(files).where(eq(files.id, gone.id));
      expect(
        await ports.db.select().from(chatFiles).where(eq(chatFiles.fileId, gone.id)),
      ).toHaveLength(0);

      await ports.db.delete(chats).where(eq(chats.id, chat.id));
      expect(await referencesOf(kept.id)).toEqual([]);
      expect(await ports.db.select().from(files).where(eq(files.id, kept.id))).toHaveLength(1);
    });
  });

  describe("files:sweep", () => {
    const blobExists = async (id: string) => (await ports.blobs.getItemRaw(id)) != null;

    test("deletes old unreferenced files with their blobs and keeps referenced and young ones", async () => {
      const chat = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "personal",
      });
      const orphan = await stored(member);
      const referenced = await stored(member);
      const pending = await stored(member);
      const missingBlob = await stored(member);
      await link(chat, member.id, [referenced.id]);
      await ports.blobs.removeItem(missingBlob.id);
      await age([orphan.id, referenced.id, missingBlob.id]);

      const result = await sweepFiles(ports);
      expect(result.files).toBeGreaterThanOrEqual(2);
      expect(result.blobFailures).toBe(0);

      const alive = await ports.db
        .select({ id: files.id })
        .from(files)
        .where(inArray(files.id, [orphan.id, referenced.id, pending.id, missingBlob.id]));
      expect(alive.map((row) => row.id).sort()).toEqual([referenced.id, pending.id].sort());
      expect(await blobExists(orphan.id)).toBe(false);
      expect(await blobExists(referenced.id)).toBe(true);
      expect(await blobExists(pending.id)).toBe(true);
    });

    test("a file freed by deleting its chat is swept once old, a file shared by a second chat is kept", async () => {
      const first = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "workspace",
      });
      const second = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "workspace",
      });
      const shared = await stored(member);
      const solo = await stored(member);
      await link(first, member.id, [shared.id, solo.id]);
      await link(second, member.id, [shared.id]);
      await age([shared.id, solo.id]);

      await ports.db.delete(chats).where(eq(chats.id, first.id));
      await sweepFiles(ports);

      expect(await ports.db.select().from(files).where(eq(files.id, shared.id))).toHaveLength(1);
      expect(await ports.db.select().from(files).where(eq(files.id, solo.id))).toHaveLength(0);
      expect(await blobExists(shared.id)).toBe(true);
      expect(await blobExists(solo.id)).toBe(false);
    });
  });

  describe("inlineStoredFiles", () => {
    const filePart = (url: string, mediaType = "application/pdf"): ModelMessage => ({
      role: "user",
      content: [
        { type: "text", text: "see" },
        { type: "file", mediaType, data: { type: "url", url: new URL(url) } },
      ],
    });

    test("replaces stored-file URLs with the decrypted bytes and passes other parts through", async () => {
      const plaintext = new Uint8Array(randomBytes(5000));
      const file = await stored(member, workspace, plaintext);
      const external = new URL("https://elsewhere.test/pic.png");
      const messages: ModelMessage[] = [
        { role: "system", content: "hello" },
        filePart(`${ORIGIN}${encryptedFileUrl(file.id, file.sealed.fragment)}`),
        {
          role: "user",
          content: [
            {
              type: "image",
              image: new URL(`${ORIGIN}${encryptedFileUrl(file.id, file.sealed.fragment)}`),
            },
            { type: "file", mediaType: "image/png", data: { type: "url", url: external } },
          ],
        },
      ];

      const out = await inlineStoredFiles(ports, workspace, messages, ORIGIN);

      expect(out[0]).toEqual(messages[0]!);
      type OutPart = {
        type: string;
        text?: string;
        image?: Uint8Array;
        data?: { type?: string; data?: Uint8Array; url?: URL };
      };
      const first = out[1]!.content as unknown as OutPart[];
      expect(first[0]).toEqual({ type: "text", text: "see" });
      expect(first[1]!.data!.type).toBe("data");
      expect(Buffer.from(first[1]!.data!.data!).equals(plaintext)).toBe(true);
      const second = out[2]!.content as unknown as OutPart[];
      expect(Buffer.from(second[0]!.image!).equals(plaintext)).toBe(true);
      expect(second[1]!.data!.url).toBe(external);
    });

    test("fails closed: wrong key, wrong parent, malformed fragment, other workspace, missing blob", async () => {
      const file = await stored(member);
      const url = (fragment: typeof file.sealed.fragment, id = file.id) =>
        `${ORIGIN}${encryptedFileUrl(id, fragment)}`;
      const run = (message: ModelMessage, workspaceId = workspace) =>
        inlineStoredFiles(ports, workspaceId, [message], ORIGIN);

      await expect(
        run(filePart(url({ ...file.sealed.fragment, objectKey: randomBytes(32) }))),
      ).rejects.toThrow("cannot be opened");
      await expect(
        run(filePart(url({ ...file.sealed.fragment, e2eeParent: toBase64Url(randomBytes(16)) }))),
      ).rejects.toThrow("cannot be opened");
      await expect(run(filePart(`${ORIGIN}/api/files/${file.id}`))).rejects.toThrow(
        "Invalid attachment",
      );
      await expect(run(filePart(url(file.sealed.fragment)), otherWorkspace)).rejects.toThrow(
        "unavailable",
      );
      await expect(run(filePart(url(file.sealed.fragment, newId())))).rejects.toThrow(
        "unavailable",
      );

      await ports.blobs.removeItem(file.id);
      await expect(run(filePart(url(file.sealed.fragment)))).rejects.toThrow("unavailable");
    });

    test("messages without stored files are returned as they are", async () => {
      const messages: ModelMessage[] = [
        { role: "user", content: "hi" },
        filePart("https://elsewhere.test/a.pdf"),
      ];
      expect(await inlineStoredFiles(ports, workspace, messages, ORIGIN)).toBe(messages);
    });
  });
});
