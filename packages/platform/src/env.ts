import { z } from "zod";

const optionalText = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const envSchema = z
  .object({
    /** Postgres connection URL, the system of record. */
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    /** Valkey (or Redis-compatible) URL for ephemeral state and fan-out. */
    VALKEY_URL: z.url({ protocol: /^rediss?$/ }),

    /**
     * Public origin of the web app (`https://radium.example`). Better Auth's base URL and trusted
     * origin, the only `Origin` accepted on OPAQUE POSTs, and the host of password reset links.
     */
    SITE_URL: z.url({ protocol: /^https?$/ }),
    /**
     * Better Auth secret (signs cookies, derives the OPAQUE per-account rate-limit key). Imports
     * from Convex keep the deployment's existing value.
     */
    BETTER_AUTH_SECRET: z.string().min(32),
    /** OPAQUE server setup (`better-auth-opaque create-setup`). Never rotates (invariant 3). */
    OPAQUE_SERVER_SETUP: z.string().min(1),
    /**
     * Shared secret of a trusted proxy in front of the server (the web app's `/api` forwarder,
     * Caddy). Only a request presenting it may name the client address used for rate limits.
     */
    AUTH_PROXY_SECRET: optionalText,
    /**
     * Signs ChatGPT subscription session cookies and encrypts the login tokens inside them (Login
     * with ChatGPT). Optional: without it the subscription routes answer 503 and ChatGPT
     * credentials cannot be used. Changing it signs every connected ChatGPT account out.
     */
    LWC_SECRET: optionalText,

    /**
     * Secret Store key-encryption keys, `version:base64,…` (32-byte keys). The highest version
     * encrypts new secrets; older versions stay until rotation re-wraps their secrets.
     */
    SECRET_STORE_KEYS: z.string().min(1),

    /**
     * Issuer of Worker access tokens (docs/deprecated/Worker/Machine_Authentication.md): the private ES256
     * JWK with `kid` that signs them, and the public JWKS (`{ keys: [...] }`, at most 5) that
     * verifies them, which may keep a retired key during rotation. Both or neither; without them
     * Workers cannot enroll or connect. `bun run worker:issuer` prints a fresh pair.
     */
    WORKER_AUTH_PRIVATE_JWK: optionalText,
    WORKER_AUTH_JWKS: optionalText,

    /**
     * Web Push (docs/deprecated/Notifications.md): the VAPID key pair (`bunx web-push generate-vapid-keys`)
     * and the contact push services require (`mailto:` or `https:`; defaults to `SITE_URL`).
     * Both keys or neither; without them notifications still reach open Tabs but no device is
     * pushed to.
     */
    WEB_PUSH_VAPID_PUBLIC_KEY: optionalText,
    WEB_PUSH_VAPID_PRIVATE_KEY: optionalText,
    WEB_PUSH_SUBJECT: optionalText,

    /** Blob storage driver: a local directory (`fs`) or an S3-compatible bucket (`s3`). */
    BLOBS_DRIVER: z.enum(["fs", "s3"]).default("fs"),
    /** `fs` driver: directory holding blobs (a compose volume in production). */
    BLOBS_DIR: z.string().min(1).default(".data/blobs"),
    /** `s3` driver: endpoint URL, for example `https://<account>.r2.cloudflarestorage.com`. */
    S3_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
    S3_BUCKET: optionalText,
    S3_REGION: z.string().min(1).default("auto"),
    S3_ACCESS_KEY_ID: optionalText,
    S3_SECRET_ACCESS_KEY: optionalText,
  })
  .superRefine((env, issues) => {
    if ((env.WORKER_AUTH_PRIVATE_JWK === undefined) !== (env.WORKER_AUTH_JWKS === undefined)) {
      issues.addIssue({
        code: "custom",
        path: ["WORKER_AUTH_JWKS"],
        message: "WORKER_AUTH_PRIVATE_JWK and WORKER_AUTH_JWKS are set together",
      });
    }

    if (
      (env.WEB_PUSH_VAPID_PUBLIC_KEY === undefined) !==
      (env.WEB_PUSH_VAPID_PRIVATE_KEY === undefined)
    ) {
      issues.addIssue({
        code: "custom",
        path: ["WEB_PUSH_VAPID_PRIVATE_KEY"],
        message: "WEB_PUSH_VAPID_PUBLIC_KEY and WEB_PUSH_VAPID_PRIVATE_KEY are set together",
      });
    }

    if (env.BLOBS_DRIVER !== "s3") return;

    const required = ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"];
    for (const name of required) {
      if (env[name as keyof typeof env] === undefined) {
        issues.addIssue({ code: "custom", path: [name], message: "required when BLOBS_DRIVER=s3" });
      }
    }
  });

export type ServerEnv = z.infer<typeof envSchema>;

/**
 * Validates the server's runtime configuration. Throws one error naming every missing or invalid
 * variable; values are never echoed because URLs and keys carry credentials.
 */
export function readEnv(source: Record<string, string | undefined> = process.env): ServerEnv {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  throw new Error(
    `Invalid server environment (see packages/server/.env.example):\n  ${problems.join("\n  ")}`,
  );
}
