import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createTRPCClient, httpLink } from "@trpc/client";
import { AwsClient } from "aws4fetch";
import { MAX_ENCRYPTED_FILE_BYTES } from "contracts/files";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import { newId } from "platform/db/id";
import { files } from "platform/db/schema/files";
import { workspaceMembers, workspaces } from "platform/db/schema/workspaces";
import { createApp } from "../http/app";
import type { ServerEnv } from "platform/env";
import { createBunPorts } from "platform/ports/bun";
import type { Ports } from "platform/ports/types";
import { createTestUser, getTestServices } from "../test/auth";
import { migrateTestDatabase } from "../test/database";
import { testEnv } from "../test/services";
import type { AppRouter } from "../trpc/router";
import { insertChatRow, sealFile, type SealedFile } from "./fixtures";
import { linkChatFiles } from "chatroom/files/chat-files";

/*
 * One suite, run once per blob driver. `fs` always runs. `s3` needs an S3-compatible endpoint
 * (RustFS from `bun run dev:services`; override with
 * TEST_S3_ENDPOINT, TEST_S3_BUCKET, TEST_S3_REGION, TEST_S3_ACCESS_KEY_ID,
 * TEST_S3_SECRET_ACCESS_KEY) and is reported as skipped, with the reason on stderr, when it is not
 * reachable: a missing service must never look like a pass.
 */

const s3 = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? "http://127.0.0.1:9000",
  bucket: process.env.TEST_S3_BUCKET ?? "radium-test",
  region: process.env.TEST_S3_REGION ?? "us-east-1",
  accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? "radium-dev",
  secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? "radium-dev-secret",
};

/** Creates the bucket if needed (a signed `PUT /bucket`); `null` when the endpoint is not up. */
async function prepareS3Bucket(): Promise<string | null> {
  const client = new AwsClient({
    service: "s3",
    region: s3.region,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
  });

  try {
    const response = await client.fetch(`${s3.endpoint}/${s3.bucket}`, {
      method: "PUT",
      signal: AbortSignal.timeout(3000),
    });
    // 409 BucketAlreadyOwnedByYou: created by an earlier run.
    if (response.ok || response.status === 409) return null;
    return `bucket setup answered ${response.status} ${await response.text()}`;
  } catch (error) {
    return `endpoint ${s3.endpoint} unreachable (${error instanceof Error ? error.message : error})`;
  }
}

const s3Problem = await prepareS3Bucket();
if (s3Problem !== null) {
  console.warn(
    `[files.test] SKIPPING the s3 variant: ${s3Problem}. Start RustFS with ` +
      "`bun run dev:services` or point TEST_S3_* at an S3 endpoint.",
  );
}

type Variant = { name: "fs" | "s3"; skip: boolean; env: () => Promise<ServerEnv> };

const variants: Variant[] = [
  {
    name: "fs",
    skip: false,
    env: async () => ({
      ...testEnv,
      BLOBS_DRIVER: "fs",
      BLOBS_DIR: await mkdtemp(join(tmpdir(), "radium-files-test-")),
    }),
  },
  {
    name: "s3",
    skip: s3Problem !== null,
    env: async () => ({
      ...testEnv,
      BLOBS_DRIVER: "s3",
      S3_ENDPOINT: s3.endpoint,
      S3_BUCKET: s3.bucket,
      S3_REGION: s3.region,
      S3_ACCESS_KEY_ID: s3.accessKeyId,
      S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
    }),
  },
];

for (const variant of variants) {
  describe.skipIf(variant.skip)(`files on ${variant.name} blobs`, () => {
    let env: ServerEnv;
    let ports: Ports;
    let server: ReturnType<typeof Bun.serve>;
    let origin: string;

    type TestUser = { id: string; email: string; headers: Headers };
    let owner: TestUser;
    let member: TestUser;
    let stranger: TestUser;
    let workspace: string;

    const clientFor = (user: TestUser) =>
      createTRPCClient<AppRouter>({
        links: [httpLink({ url: `${origin}/api/trpc`, headers: () => user.headers })],
      });

    /** Uploads sealed bytes; `override` replaces form fields (`null` removes one). */
    async function upload(
      user: TestUser,
      options: {
        bytes?: Uint8Array;
        workspaceId?: string;
        contentType?: string;
        override?: Record<string, string | null>;
      } = {},
    ) {
      const workspaceId = options.workspaceId ?? workspace;
      const sealed: SealedFile = await sealFile(workspaceId, new Uint8Array([1, 2, 3, 4]), {
        contentType: options.contentType,
      });
      const bytes = options.bytes ?? sealed.envelope;
      const form = new FormData();
      form.set("workspace", workspaceId);
      form.set("file", new File([bytes], "upload.bin"));
      const fields: Record<string, string> = {
        fileId: sealed.fields.fileId,
        e2eeParent: sealed.fields.e2eeParent,
        capsule: sealed.fields.capsule,
        chatEpoch: String(sealed.fields.chatEpoch),
        contentType: sealed.fields.contentType,
      };
      for (const [name, value] of Object.entries({ ...fields, ...options.override })) {
        if (value !== null) form.set(name, value);
      }
      const uploaded = await clientFor(user).files.upload.mutate(form);
      return { uploaded, bytes, sealed };
    }

    const download = (id: string, user?: TestUser, headers?: Record<string, string>) => {
      const merged = new Headers(user?.headers);
      new Headers(headers).forEach((value, key) => merged.set(key, value));
      return fetch(`${origin}/api/files/${id}`, { headers: merged });
    };

    beforeAll(async () => {
      await migrateTestDatabase();
      env = await variant.env();
      ports = await createBunPorts(env);

      [owner, member, stranger] = await Promise.all([
        createTestUser(),
        createTestUser(),
        createTestUser(),
      ]);
      const services = await getTestServices();

      workspace = newId();
      await ports.db.insert(workspaces).values({ id: workspace, ownerId: owner.id });
      await ports.db
        .insert(workspaceMembers)
        .values({ id: newId(), workspaceId: workspace, userId: member.id });

      const app = createApp(async () => ({ ...services, env, ports }));
      server = Bun.serve({ port: 0, fetch: app.fetch });
      origin = `http://localhost:${server.port}`;
    });

    afterAll(async () => {
      await server.stop(true);
      await ports.close();
      if (env.BLOBS_DRIVER === "fs") await rm(env.BLOBS_DIR, { recursive: true, force: true });
    });

    test("an upload stores the sealed bytes and E2EE metadata, and downloads are hardened", async () => {
      const { uploaded, bytes, sealed } = await upload(member, {
        contentType: "Image/PNG",
        bytes: new Uint8Array(randomBytes(300_000)),
      });
      expect(uploaded).toMatchObject({
        size: bytes.byteLength,
        contentType: "image/png",
        sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      });

      const [row] = await ports.db.select().from(files).where(eq(files.id, uploaded.id));
      expect(row).toMatchObject({
        uploaderId: member.id,
        workspaceId: workspace,
        e2eeFileId: sealed.fields.fileId,
        e2eeParent: sealed.fields.e2eeParent,
        chatEpoch: 1,
      });
      expect(row!.capsule.byteLength).toBeGreaterThan(0);

      const response = await download(uploaded.id, member);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(response.headers.get("content-disposition")).toBe("attachment");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toContain("private");
      expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    });

    test("uploads without well-formed E2EE metadata are refused", async () => {
      const bad: Record<string, string | null>[] = [
        { fileId: null },
        { fileId: "short" },
        { e2eeParent: "AAAA" },
        { capsule: "AAAA" },
        { chatEpoch: "0" },
        { chatEpoch: "1.5" },
        { chatEpoch: null },
        { contentType: "not a media type\r\nX-Evil: 1" },
        { contentType: "text/html; charset=utf-8" },
        { contentType: null },
      ];
      for (const override of bad) {
        await expect(upload(owner, { override })).rejects.toMatchObject({
          data: { code: "BAD_REQUEST" },
        });
      }
    });

    test("a matching ETag answers 304 only to a caller who may read the file", async () => {
      const { uploaded } = await upload(owner);
      const etag = `"${uploaded.sha256}"`;

      expect((await download(uploaded.id, owner, { "if-none-match": etag })).status).toBe(304);
      expect((await download(uploaded.id, stranger, { "if-none-match": etag })).status).toBe(404);
    });

    test("the size cap covers the envelope overhead, is exact and enforced before the body is read", async () => {
      const atCap = await upload(owner, {
        bytes: new Uint8Array(MAX_ENCRYPTED_FILE_BYTES).fill(7),
      });
      expect(atCap.uploaded.size).toBe(MAX_ENCRYPTED_FILE_BYTES);

      // One byte over reaches the procedure, which refuses it.
      await expect(
        upload(owner, { bytes: new Uint8Array(MAX_ENCRYPTED_FILE_BYTES + 1) }),
      ).rejects.toMatchObject({ data: { code: "PAYLOAD_TOO_LARGE" } });

      // Far over the cap: refused from `Content-Length` alone, before tRPC buffers anything.
      const form = new FormData();
      form.set("workspace", workspace);
      form.set(
        "file",
        new File([new Uint8Array(MAX_ENCRYPTED_FILE_BYTES + 256 * 1024)], "big.bin"),
      );
      const response = await fetch(`${origin}/api/trpc/files.upload`, {
        method: "POST",
        headers: owner.headers,
        body: form,
      });
      expect(response.status).toBe(413);
    });

    test("cross-origin multipart uploads are rejected; same-origin and Origin-less ones pass", async () => {
      const form = async () => {
        const sealed = await sealFile(workspace, new Uint8Array([1, 2, 3]));
        const body = new FormData();
        body.set("workspace", workspace);
        body.set("file", new File([sealed.envelope], "upload.bin"));
        body.set("fileId", sealed.fields.fileId);
        body.set("e2eeParent", sealed.fields.e2eeParent);
        body.set("capsule", sealed.fields.capsule);
        body.set("chatEpoch", String(sealed.fields.chatEpoch));
        body.set("contentType", sealed.fields.contentType);
        return body;
      };
      const post = async (originValue?: string) => {
        const headers = new Headers(owner.headers);
        if (originValue) headers.set("origin", originValue);
        return fetch(`${origin}/api/trpc/files.upload`, {
          method: "POST",
          headers,
          body: await form(),
        });
      };

      expect((await post("https://evil.example")).status).toBe(403);
      // A sibling subdomain is a different origin: its host never matches this request's host.
      expect((await post(`http://sub.${new URL(origin).host}`)).status).toBe(403);
      expect((await post(origin)).status).toBe(200);
      expect((await post()).status).toBe(200);
    });

    test("a pending upload is the uploader's alone; a referencing chat opens it to the chat's readers only", async () => {
      const { uploaded } = await upload(member);
      expect((await download(uploaded.id, member)).status).toBe(200);
      // Owner and stranger: not the uploader. No existence leak, same answer as a missing id.
      const missing = await download(newId(), member);
      for (const other of [owner, stranger]) {
        const response = await download(uploaded.id, other);
        expect(response.status).toBe(404);
        expect(await response.text()).toBe(await missing.clone().text());
      }
      expect((await download(uploaded.id)).status).toBe(401);

      // A personal chat stays private from the workspace owner, even though it references the file.
      const personal = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "personal",
      });
      await ports.db.transaction((tx) =>
        linkChatFiles(tx, {
          chatId: personal.id,
          workspaceId: workspace,
          userId: member.id,
          fileIds: [uploaded.id],
        }),
      );
      expect((await download(uploaded.id, owner)).status).toBe(404);
      expect((await download(uploaded.id, stranger)).status).toBe(404);

      // A shared chat picks the owner: they may read it, so they may read its files.
      const shared = await insertChatRow(ports.db, {
        workspaceId: workspace,
        userId: member.id,
        scope: "shared",
        members: [owner.id],
      });
      await ports.db.transaction((tx) =>
        linkChatFiles(tx, {
          chatId: shared.id,
          workspaceId: workspace,
          userId: member.id,
          fileIds: [uploaded.id],
        }),
      );
      expect((await download(uploaded.id, owner)).status).toBe(200);
      expect((await download(uploaded.id, stranger)).status).toBe(404);
    });

    test("workspace access gates everything: a removed member loses their own uploads", async () => {
      const leaver = await createTestUser();
      await ports.db
        .insert(workspaceMembers)
        .values({ id: newId(), workspaceId: workspace, userId: leaver.id });
      const { uploaded } = await upload(leaver);
      expect((await download(uploaded.id, leaver)).status).toBe(200);

      await ports.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, leaver.id));
      expect((await download(uploaded.id, leaver)).status).toBe(404);
    });

    test("uploading needs access to the workspace; unknown ids are 404", async () => {
      await expect(upload(stranger)).rejects.toMatchObject({
        data: { code: "NOT_FOUND" },
      });
      await expect(upload(owner, { workspaceId: newId() })).rejects.toMatchObject({
        data: { code: "NOT_FOUND" },
      });

      const response = await download(newId(), owner);
      expect(response.status).toBe(404);
    });
  });
}
