import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createTRPCClient, httpLink } from "@trpc/client";
import { AwsClient } from "aws4fetch";
import { MAX_FILE_BYTES } from "contracts/files";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import { newId } from "../db/id";
import { workspaceMembers, workspaces } from "../db/schema/workspaces";
import { createApp } from "../http/app";
import type { ServerEnv } from "../env";
import { createBunPorts } from "../ports/bun";
import type { Ports } from "../ports/types";
import { createTestContext, createTestUser } from "../test/auth";
import { migrateTestDatabase } from "../test/database";
import { testEnv } from "../test/services";
import type { AppRouter } from "../trpc/router";

/*
 * One suite, run once per blob driver. `fs` always runs. `s3` needs an S3-compatible endpoint
 * (RustFS from `docker compose -f compose.dev.yml --profile s3 up -d`; override with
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
      "`docker compose -f compose.dev.yml --profile s3 up -d` or point TEST_S3_* at an S3 endpoint.",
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

    function upload(
      user: TestUser,
      bytes: Uint8Array,
      type = "application/octet-stream",
      workspaceId = workspace,
    ) {
      const form = new FormData();
      form.set("workspace", workspaceId);
      form.set("file", new File([bytes], "upload.bin", { type }));
      form.set("contentType", type);
      return clientFor(user).files.upload.mutate(form);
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
      const { auth, secrets } = await createTestContext();

      workspace = newId();
      await ports.db.insert(workspaces).values({ id: workspace, ownerId: owner.id, name: "Files" });
      await ports.db
        .insert(workspaceMembers)
        .values({ id: newId(), workspaceId: workspace, userId: member.id });

      const app = createApp(async () => ({ env, ports, auth, secrets }));
      server = Bun.serve({ port: 0, fetch: app.fetch });
      origin = `http://localhost:${server.port}`;
    });

    afterAll(async () => {
      await server.stop(true);
      await ports.close();
      if (env.BLOBS_DRIVER === "fs") await rm(env.BLOBS_DIR, { recursive: true, force: true });
    });

    test("an upload round-trips every byte value exactly", async () => {
      const bytes = new Uint8Array(randomBytes(300_000));
      bytes.set(Array.from({ length: 256 }, (_, value) => value));

      const uploaded = await upload(member, bytes);
      expect(uploaded).toMatchObject({
        size: bytes.byteLength,
        contentType: "application/octet-stream",
        sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      });

      const response = await download(uploaded.id, member);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    });

    test("downloads are hardened: nosniff, private, attachment outside the image allow-list", async () => {
      const png = await upload(owner, new Uint8Array([1, 2, 3]), "image/png");
      const html = await upload(owner, new Uint8Array([4]), "Text/HTML; charset=utf-8");
      const svg = await upload(owner, new Uint8Array([5]), "image/svg+xml");
      const junk = await upload(owner, new Uint8Array([6]), "not a media type\r\nX-Evil: 1");

      const inline = await download(png.id, owner);
      expect(inline.headers.get("content-type")).toBe("image/png");
      expect(inline.headers.get("content-disposition")).toBeNull();
      expect(inline.headers.get("x-content-type-options")).toBe("nosniff");
      expect(inline.headers.get("cache-control")).toContain("private");

      expect(html.contentType).toBe("text/html");
      expect((await download(html.id, owner)).headers.get("content-disposition")).toBe(
        "attachment",
      );
      expect((await download(svg.id, owner)).headers.get("content-disposition")).toBe("attachment");
      expect(junk.contentType).toBe("application/octet-stream");
    });

    test("a matching ETag answers 304 only to a caller who may read the file", async () => {
      const uploaded = await upload(owner, new Uint8Array([9, 9]));
      const etag = `"${uploaded.sha256}"`;

      expect((await download(uploaded.id, owner, { "if-none-match": etag })).status).toBe(304);
      expect((await download(uploaded.id, stranger, { "if-none-match": etag })).status).toBe(404);
    });

    test("the size cap is exact and enforced before the whole body is read", async () => {
      const atCap = await upload(owner, new Uint8Array(MAX_FILE_BYTES).fill(7));
      expect(atCap.size).toBe(MAX_FILE_BYTES);

      // One byte over reaches the procedure, which refuses it.
      await expect(upload(owner, new Uint8Array(MAX_FILE_BYTES + 1))).rejects.toMatchObject({
        data: { code: "PAYLOAD_TOO_LARGE" },
      });

      // Far over the cap: refused from `Content-Length` alone, before tRPC buffers anything.
      const form = new FormData();
      form.set("workspace", workspace);
      form.set("file", new File([new Uint8Array(MAX_FILE_BYTES + 256 * 1024)], "big.bin"));
      const response = await fetch(`${origin}/api/trpc/files.upload`, {
        method: "POST",
        headers: owner.headers,
        body: form,
      });
      expect(response.status).toBe(413);
    });

    test("only the uploader can read a file, and only while they still have workspace access", async () => {
      const uploaded = await upload(member, new Uint8Array([1, 2, 3, 4]));

      expect((await download(uploaded.id, member)).status).toBe(200);
      // Owner and stranger: not the uploader. No existence leak, same answer as a missing id.
      const missing = await download(newId(), member);
      for (const other of [owner, stranger]) {
        const response = await download(uploaded.id, other);
        expect(response.status).toBe(404);
        expect(await response.text()).toBe(await missing.clone().text());
      }
      expect((await download(uploaded.id)).status).toBe(401);

      // Losing membership revokes the uploader's own access.
      await ports.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, member.id));
      expect((await download(uploaded.id, member)).status).toBe(404);
    });

    test("uploading needs access to the workspace; unknown ids are 404", async () => {
      await expect(upload(stranger, new Uint8Array([1]))).rejects.toMatchObject({
        data: { code: "NOT_FOUND" },
      });
      await expect(upload(owner, new Uint8Array([1]), "text/plain", newId())).rejects.toMatchObject(
        {
          data: { code: "NOT_FOUND" },
        },
      );

      const response = await download(newId(), owner);
      expect(response.status).toBe(404);
    });
  });
}
