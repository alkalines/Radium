import { afterAll, describe, expect, test } from "bun:test";
import { AwsClient } from "aws4fetch";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ServerEnv } from "../env";
import { newId } from "../db/id";
import { testEnv } from "../testkit/services";
import { createBlobs } from "./blobs";

/*
 * The blob port on both drivers. The `s3` variant needs RustFS (`docker compose -f docker-compose-dev.yml
 * --profile s3 up -d`) or any S3 endpoint named by TEST_S3_*; it is skipped, loudly, when the
 * endpoint is unreachable.
 */

const s3 = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? "http://127.0.0.1:9000",
  bucket: process.env.TEST_S3_BUCKET ?? "radium-test",
  region: process.env.TEST_S3_REGION ?? "us-east-1",
  accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? "radium-dev",
  secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? "radium-dev-secret",
};

/** Creates the bucket if needed (a signed `PUT /bucket`); resolves the reason when unusable. */
async function prepareS3Bucket(): Promise<string | null> {
  const client = new AwsClient({ service: "s3", ...s3 });
  try {
    const response = await client.fetch(`${s3.endpoint}/${s3.bucket}`, {
      method: "PUT",
      signal: AbortSignal.timeout(3000),
    });
    // 409: the bucket already exists from an earlier run.
    if (response.ok || response.status === 409) return null;
    return `bucket setup answered ${response.status} ${await response.text()}`;
  } catch (error) {
    return `endpoint ${s3.endpoint} unreachable (${error instanceof Error ? error.message : error})`;
  }
}

const s3Problem = await prepareS3Bucket();
if (s3Problem !== null) {
  console.warn(
    `[blobs.test] SKIPPING the s3 variant: ${s3Problem}. Start RustFS with ` +
      "`docker compose -f docker-compose-dev.yml --profile s3 up -d` or point TEST_S3_* at an S3 endpoint.",
  );
}

const directories: string[] = [];
afterAll(async () => {
  await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

const variants: { name: string; skip: boolean; env: () => Promise<ServerEnv> }[] = [
  {
    name: "fs",
    skip: false,
    env: async () => {
      const dir = await mkdtemp(join(tmpdir(), "radium-blobs-test-"));
      directories.push(dir);
      return { ...testEnv, BLOBS_DRIVER: "fs", BLOBS_DIR: dir };
    },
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
  describe.skipIf(variant.skip)(`blobs port on ${variant.name}`, () => {
    test("stores bytes exactly, reports missing keys as null, and removes", async () => {
      const blobs = createBlobs(await variant.env());
      const key = newId();
      const bytes = new Uint8Array(randomBytes(200_000));
      bytes.set(Array.from({ length: 256 }, (_, value) => value));

      expect(await blobs.getItemRaw(key)).toBeNull();

      await blobs.setItemRaw(key, bytes);
      const stored = new Uint8Array((await blobs.getItemRaw<Uint8Array | ArrayBuffer>(key))!);
      expect(Buffer.from(stored).equals(bytes)).toBe(true);

      await blobs.setItemRaw(key, new Uint8Array(0));
      const empty = new Uint8Array((await blobs.getItemRaw<Uint8Array | ArrayBuffer>(key))!);
      expect(empty.byteLength).toBe(0);

      await blobs.removeItem(key);
      expect(await blobs.getItemRaw(key)).toBeNull();
      await blobs.dispose();
    });

    test("rejects keys that could leave the store", async () => {
      const blobs = createBlobs(await variant.env());

      await expect(blobs.getItemRaw("../escape")).rejects.toThrow();
      await blobs.dispose();
    });
  });
}
