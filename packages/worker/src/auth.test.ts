import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, importJWK, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerIdentity } from "contracts/worker/auth";
import { recoverPendingIdentity, setupWorker } from "./auth/enrollment.js";
import { createMachineTokenFetcher, requestMachineToken } from "./auth/token.js";
import type { WorkerFetch } from "./client.js";
import {
  parseSetupCode,
  warnIfInsecureOrigin,
  WorkerAuthError,
  WorkerProtocolError,
} from "./protocol.js";
import {
  createPendingState,
  readWorkerState,
  saveWorkerIdentity,
  type WorkerState,
} from "./auth/state.js";

const directories: string[] = [];
const proofType = "radium-worker-proof+jwt";
const serverUrl = "https://radium.example";

beforeEach(() => {
  vi.stubEnv("RADIUM_WORKER_CREDENTIAL_STORE", "file");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** A tRPC call the fake server received: procedure path, JSON input and request headers. */
type Call = { path: string; input: Record<string, unknown>; headers: Headers };

/** A tRPC error answer: the procedure's code and HTTP status, as packages/server sends them. */
class Refusal {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {}
}

/**
 * Serve tRPC HTTP calls (`httpLink`, no transformer) from `handle`: results become `{result:{data}}`,
 * a {@link Refusal} becomes the server's error envelope with its status.
 */
function trpcServer(handle: (call: Call) => unknown, calls: Call[] = []): WorkerFetch {
  return async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(serverUrl);
    expect(init?.redirect).toBe("error");
    const call: Call = {
      path: url.pathname.replace("/api/trpc/", ""),
      input: JSON.parse(String(init?.body)) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    const result = await handle(call);
    if (result instanceof Refusal) {
      return jsonResponse(
        { error: { message: "denied", code: -32001, data: { code: result.code } } },
        result.status,
      );
    }
    return jsonResponse({ result: { data: result } });
  };
}

/**
 * A fake server for a full `setupWorker` run: recovery is refused, enrollment returns `returned`,
 * token exchange and key publishing succeed.
 */
function enrollmentFetch(returned: WorkerIdentity, now: number, calls: Call[] = []): WorkerFetch {
  const challenges = new Map<string, string>();
  return trpcServer(({ path, input }) => {
    if (path === "worker.auth.challenge") {
      const id = `challenge-${challenges.size + 1}`;
      challenges.set(id, String(input.kind));
      return { challengeId: id, expiresAt: now + 60_000, audience: serverUrl };
    }
    if (path === "worker.auth.complete") {
      const kind = challenges.get(String(input.challengeId));
      if (kind === "recover") return new Refusal("UNAUTHORIZED", 401);
      if (kind === "enroll") return returned;
      return { token: "access-token", expiresAt: now + 300_000 };
    }
    expect(path).toBe("worker.publishKeys");
    return null;
  }, calls);
}

/**
 * A fake server for a committed enrollment whose response was lost: recovery returns `returned`,
 * token exchange and key publishing succeed, and enrollment completion fails the run if attempted.
 */
function recoveryFetch(returned: WorkerIdentity, now: number, calls: Call[] = []): WorkerFetch {
  const challenges = new Map<string, string>();
  return trpcServer(({ path, input }) => {
    if (path === "worker.auth.challenge") {
      const id = `challenge-${challenges.size + 1}`;
      challenges.set(id, String(input.kind));
      return { challengeId: id, expiresAt: now + 60_000, audience: serverUrl };
    }
    if (path === "worker.auth.complete") {
      const kind = challenges.get(String(input.challengeId));
      if (kind === "recover") return returned;
      if (kind === "token") return { token: "access-token", expiresAt: now + 300_000 };
      throw new Error("enrollment must not be attempted");
    }
    expect(path).toBe("worker.publishKeys");
    return null;
  }, calls);
}

describe("Worker setup codes", () => {
  const now = 2_000_000_000_000;

  it("accepts exactly a v3 code and refuses codes of the previous backend", () => {
    const fields = setupFields(now);
    const setup = parseSetupCode(encodeSetup(fields), now);
    expect(setup).toMatchObject({
      serverUrl,
      enrollmentId: fields.enrollmentId,
      token: fields.token,
      expiresAt: fields.expiresAt,
      pairing: { pairingId: fields.pairingId, owner: fields.owner },
    });
    expect(setup.pairing.secret).toHaveLength(32);

    for (const invalid of [
      { ...fields, serverUrl: "https://radium.example/path" },
      { ...fields, serverUrl: "https://user:pass@radium.example" },
      { ...fields, serverUrl: "ftp://radium.example" },
      { ...fields, version: 2 },
      { ...fields, extra: true },
      { ...fields, convexUrl: "https://radium.convex.cloud" },
      { ...fields, expiresAt: now },
      { ...fields, secret: Buffer.alloc(16).toString("base64url") },
    ]) {
      expect(() => parseSetupCode(encodeSetup(invalid), now)).toThrow(WorkerProtocolError);
    }
    const { pairingId: _pairingId, secret: _secret, owner: _owner, ...unpaired } = fields;
    expect(() => parseSetupCode(encodeSetup(unpaired), now)).toThrow(WorkerProtocolError);
    for (const prefix of ["radium-worker-v1.", "radium-worker-v2."]) {
      expect(() => parseSetupCode(encodeSetup(fields, prefix), now)).toThrow(
        "previous Radium backend",
      );
    }
  });

  it("accepts exactly a v4 re-enrollment code and refuses malformed variants", () => {
    const fields = reenrollFields(now);
    const setup = parseSetupCode(encodeSetup(fields, "radium-worker-v4."), now);
    expect(setup).toMatchObject({
      kind: "reenroll",
      workerId: fields.workerId,
      enrollmentId: fields.enrollmentId,
      serverUrl,
    });
    expect(setup.pairing.secret).toHaveLength(32);

    const { workerId: _workerId, ...withoutWorker } = fields;
    const { kind: _kind, ...withoutKind } = fields;
    for (const invalid of [
      { ...fields, kind: "enroll" },
      { ...fields, kind: "setup" },
      withoutWorker,
      withoutKind,
      { ...fields, workerId: "" },
      { ...fields, extra: true },
      { ...fields, version: 3 },
      { ...fields, expiresAt: now },
    ]) {
      expect(() => parseSetupCode(encodeSetup(invalid, "radium-worker-v4."), now)).toThrow(
        WorkerProtocolError,
      );
    }
    // The v4 fields are not a v3 code, and a v3 code is not a re-enrollment.
    expect(() => parseSetupCode(encodeSetup(fields), now)).toThrow(WorkerProtocolError);
    expect(() => parseSetupCode(encodeSetup(setupFields(now), "radium-worker-v4."), now)).toThrow(
      WorkerProtocolError,
    );
  });

  it("accepts any HTTP(S) origin but warns about plain HTTP beyond this machine", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const lan = parseSetupCode(
      encodeSetup({ ...setupFields(now), serverUrl: "http://10.0.0.5:3001" }),
      now,
    );
    expect(lan.serverUrl).toBe("http://10.0.0.5:3001");

    for (const origin of [
      "https://radium.example",
      "http://localhost:3001",
      "http://127.0.0.1:3001",
      "http://[::1]:3001",
    ]) {
      warnIfInsecureOrigin(origin);
    }
    expect(warn).not.toHaveBeenCalled();
    warnIfInsecureOrigin(lan.serverUrl);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("plain HTTP");
  });
});

describe("Worker machine authentication", () => {
  it("persists the key before networking, enrolls only after trying recovery, then pairs", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = setupFields(now);
    const calls: Call[] = [];
    const challenges = new Map<string, string>();
    let stateBeforeNetwork: WorkerState | null = null;
    let observedStateText = "";

    const fetchImpl = trpcServer(async ({ path, input }) => {
      if (path === "worker.auth.challenge") {
        if (!stateBeforeNetwork) {
          stateBeforeNetwork = await readWorkerState(directory);
          observedStateText = await readFile(join(directory, "worker-state.json"), "utf8");
        }
        const id = `challenge-${challenges.size + 1}`;
        challenges.set(id, String(input.kind));
        return { challengeId: id, expiresAt: now + 60_000, audience: serverUrl };
      }
      if (path === "worker.auth.complete") {
        const kind = challenges.get(String(input.challengeId));
        expect(kind).toBeDefined();
        await verifyProof(String(input.proof), stateBeforeNetwork!, String(input.challengeId), now);
        if (kind === "recover") return new Refusal("UNAUTHORIZED", 401);
        if (kind === "enroll") return identity;
        return { token: "access-token", expiresAt: now + 300_000 };
      }
      expect(path).toBe("worker.publishKeys");
      return null;
    }, calls);

    const result = await setupWorker(directory, encodeSetup(fields), { fetchImpl, now: () => now });
    const saved = await readWorkerState(directory);
    const stateText = await readFile(join(directory, "worker-state.json"), "utf8");

    expect(stateBeforeNetwork).not.toBeNull();
    expect(stateBeforeNetwork!.identity).toBeUndefined();
    expect(observedStateText).not.toContain(fields.token);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, "worker-state.json"))).mode & 0o777).toBe(0o600);
    expect(calls.map(({ path, input }) => (input.kind as string) ?? path)).toEqual([
      "recover",
      "worker.auth.complete",
      "enroll",
      "worker.auth.complete",
      "token",
      "worker.auth.complete",
      "worker.publishKeys",
    ]);
    expect(calls[1]!.input).not.toHaveProperty("token");
    expect(calls[3]!.input.token).toBe(fields.token);
    expect(calls[5]!.input).not.toHaveProperty("token");
    const publish = calls[6]!;
    expect(publish.headers.get("authorization")).toBe("Bearer access-token");
    expect(publish.input).toMatchObject({ pairingId: fields.pairingId, suite: 1 });
    expect(publish.input.encryptionPublicKey).toMatch(/^[A-Za-z0-9_-]+$/);

    expect(result).toEqual(identity);
    expect(saved?.identity).toEqual(identity);
    expect(saved?.setup).toEqual({
      serverUrl,
      enrollmentId: fields.enrollmentId,
      expiresAt: fields.expiresAt,
    });
    expect(saved?.e2ee?.owner).toEqual(fields.owner);
    expect(saved?.e2ee?.encryptionPublicKey).toBe(publish.input.encryptionPublicKey);
    expect(stateText).not.toContain(fields.token);
    expect(stateText).not.toContain(fields.secret);
  });

  it("recovers a lost enrollment response after the setup code expires", async () => {
    const initialNow = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = setupFields(initialNow, initialNow + 10_000);
    let requestId: unknown;
    let publicKey: unknown;
    let now = initialNow;

    const firstFetch = trpcServer(({ path, input }) => {
      if (path === "worker.auth.challenge") {
        requestId = input.requestId;
        publicKey = input.publicKey;
        return {
          challengeId: `first-${String(input.kind)}`,
          expiresAt: now + 60_000,
          audience: serverUrl,
        };
      }
      if (input.challengeId === "first-recover") return new Refusal("UNAUTHORIZED", 401);
      throw new TypeError("simulated lost completion response");
    });

    await expect(
      setupWorker(directory, encodeSetup(fields), { fetchImpl: firstFetch, now: () => now }),
    ).rejects.toThrow(WorkerProtocolError);
    const pending = await readWorkerState(directory);
    expect(pending?.identity).toBeUndefined();
    expect(pending?.requestId).toBe(requestId);
    expect(pending?.publicKey).toEqual(publicKey);

    now = fields.expiresAt + 1;
    const calls: Call[] = [];
    const restartFetch = trpcServer(({ path, input }) => {
      if (path === "worker.auth.challenge") {
        expect(input).toMatchObject({ kind: "recover", requestId, publicKey });
        return { challengeId: "restart-recover", expiresAt: now + 60_000, audience: serverUrl };
      }
      expect(input).not.toHaveProperty("token");
      return identity;
    }, calls);

    const recovered = await recoverPendingIdentity(directory, pending!, {
      fetchImpl: restartFetch,
      now: () => now,
    });
    expect(calls).toHaveLength(2);
    expect(recovered.identity).toEqual(identity);
  });

  it("refuses a challenge for another audience and keeps only the code of a refusal", async () => {
    const now = 2_000_000_000_000;
    const state = await enrolledState(now);
    const foreign = trpcServer(() => ({
      challengeId: "c",
      expiresAt: now + 60_000,
      audience: "https://other.example",
    }));
    await expect(
      requestMachineToken(state, { fetchImpl: foreign, now: () => now }),
    ).rejects.toThrow("challenge is invalid");

    const limited = trpcServer(() => new Refusal("TOO_MANY_REQUESTS", 429));
    const error = await requestMachineToken(state, { fetchImpl: limited, now: () => now }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(WorkerAuthError);
    expect(error).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect((error as Error).message).not.toContain("denied");
  });

  it("caches the access token until shortly before expiry and shares one exchange", async () => {
    const initialNow = 2_000_000_000_000;
    let now = initialNow;
    const state = await enrolledState(now);
    let exchanges = 0;
    const fetchImpl = trpcServer(async ({ path }) => {
      if (path === "worker.auth.challenge") {
        await new Promise((resolve) => setImmediate(resolve));
        return { challengeId: `c-${exchanges}`, expiresAt: now + 60_000, audience: serverUrl };
      }
      exchanges += 1;
      // Real server tokens live five minutes; the cache refreshes 120 s before expiry (the skew
      // must exceed the server's 60 s socket-rotation lead so a rotated socket mints afresh).
      return { token: `token-${exchanges}`, expiresAt: now + 300_000 };
    });

    const tokens = createMachineTokenFetcher(state, { fetchImpl, now: () => now });
    expect(await Promise.all([tokens.token(), tokens.token()])).toEqual(["token-1", "token-1"]);
    now += 179_000;
    expect(await tokens.token()).toBe("token-1");
    now += 2_000;
    expect(await tokens.token()).toBe("token-2");
    tokens.invalidate();
    expect(await tokens.token()).toBe("token-3");
    expect(exchanges).toBe(3);
  });

  it("rejects an already expired access token", async () => {
    const now = 2_000_000_000_000;
    const state = await enrolledState(now);
    const fetchImpl = trpcServer(({ path }) =>
      path === "worker.auth.challenge"
        ? { challengeId: "c", expiresAt: now + 60_000, audience: serverUrl }
        : { token: "expired", expiresAt: now },
    );
    await expect(
      createMachineTokenFetcher(state, { fetchImpl, now: () => now }).token(),
    ).rejects.toThrow("invalid token");
  });

  it("does not replace a completed identity", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = setupFields(now);
    const pending = await createPendingState(directory, parseSetupCode(encodeSetup(fields), now));
    const completed = await saveWorkerIdentity(directory, pending, identity);
    const fetchImpl: WorkerFetch = async () => {
      throw new Error("network must not be reached");
    };

    await expect(
      setupWorker(directory, encodeSetup(fields), { fetchImpl, now: () => now }),
    ).rejects.toThrow("already has an identity");
    const after = await readWorkerState(directory);
    expect(after?.requestId).toBe(completed.requestId);
    expect(after?.identity).toEqual(identity);
  });

  it("re-enrollment setup replaces previous-backend state and enrolls under the pinned Worker", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const legacy = await writePreviousBackendState(directory);
    const fields = reenrollFields(now);

    const result = await setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
      fetchImpl: enrollmentFetch(identity, now),
      now: () => now,
    });

    expect(result).toEqual(identity);
    const saved = await readWorkerState(directory);
    expect(saved?.identity).toEqual(identity);
    expect(saved?.requestId).not.toBe(legacy.requestId);
    expect(saved?.setup.enrollmentId).toBe(fields.enrollmentId);
  });

  it("re-enrollment setup replaces state whose credential entry is missing", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = reenrollFields(now);
    const pending = await createPendingState(
      directory,
      parseSetupCode(encodeSetup(setupFields(now)), now),
    );
    const completed = await saveWorkerIdentity(directory, pending, identity);
    await rm(join(directory, `.worker-credential-${completed.requestId}.json`));
    await expect(readWorkerState(directory)).rejects.toThrow("private key is missing");

    const result = await setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
      fetchImpl: enrollmentFetch(identity, now),
      now: () => now,
    });

    expect(result).toEqual(identity);
    const saved = await readWorkerState(directory);
    expect(saved?.identity).toEqual(identity);
    expect(saved?.requestId).not.toBe(completed.requestId);
  });

  it("a v3 setup code against previous-backend state still refuses and writes nothing", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const legacy = await writePreviousBackendState(directory);
    let called = false;
    const fetchImpl: WorkerFetch = async () => {
      called = true;
      throw new Error("network must not be reached");
    };

    await expect(
      setupWorker(directory, encodeSetup(setupFields(now)), { fetchImpl, now: () => now }),
    ).rejects.toThrow("previous Radium backend");
    expect(called).toBe(false);
    expect(JSON.parse(await readFile(join(directory, "worker-state.json"), "utf8"))).toEqual(
      legacy,
    );
  });

  it("re-enrollment setup refuses an identity for a different Worker than the code pins", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = reenrollFields(now);

    await expect(
      setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
        fetchImpl: enrollmentFetch({ ...identity, workerId: "someone-else" }, now),
        now: () => now,
      }),
    ).rejects.toThrow("different Worker");
    const pending = await readWorkerState(directory);
    expect(pending?.identity).toBeUndefined();
  });

  it("re-enrollment setup recovers a same-server pending state instead of discarding its key", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = reenrollFields(now);
    const pending = await createPendingState(
      directory,
      parseSetupCode(encodeSetup(fields, "radium-worker-v4."), now),
    );
    const calls: Call[] = [];

    const result = await setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
      fetchImpl: recoveryFetch(identity, now, calls),
      now: () => now,
    });

    expect(result).toEqual(identity);
    expect(calls[0]!.input).toMatchObject({
      kind: "recover",
      requestId: pending.requestId,
      publicKey: pending.publicKey,
      enrollmentId: fields.enrollmentId,
    });
    expect(calls.map(({ path, input }) => (input.kind as string) ?? path)).toEqual([
      "recover",
      "worker.auth.complete",
      "token",
      "worker.auth.complete",
      "worker.publishKeys",
    ]);
    const saved = await readWorkerState(directory);
    expect(saved?.requestId).toBe(pending.requestId);
    expect(saved?.identity).toEqual(identity);
    expect(saved?.setup.enrollmentId).toBe(fields.enrollmentId);
  });

  it("re-enrollment setup discards a pending state with no server receipt and enrolls fresh", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = reenrollFields(now);
    const pending = await createPendingState(
      directory,
      parseSetupCode(encodeSetup(fields, "radium-worker-v4."), now),
    );
    const calls: Call[] = [];

    const result = await setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
      fetchImpl: enrollmentFetch(identity, now, calls),
      now: () => now,
    });

    expect(result).toEqual(identity);
    expect(calls[0]!.input).toMatchObject({ kind: "recover", requestId: pending.requestId });
    expect(calls.map(({ path, input }) => (input.kind as string) ?? path)).toEqual([
      "recover",
      "worker.auth.complete",
      "recover",
      "worker.auth.complete",
      "enroll",
      "worker.auth.complete",
      "token",
      "worker.auth.complete",
      "worker.publishKeys",
    ]);
    const saved = await readWorkerState(directory);
    expect(saved?.identity).toEqual(identity);
    expect(saved?.requestId).not.toBe(pending.requestId);
    expect(saved?.setup.enrollmentId).toBe(fields.enrollmentId);
    expect(calls[4]!.input).toMatchObject({ requestId: saved?.requestId });
    expect(calls[5]!.input).toMatchObject({ token: fields.token });
  });

  it("re-enrollment setup still discards an identity-bearing state", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = reenrollFields(now);
    const pending = await createPendingState(
      directory,
      parseSetupCode(encodeSetup(fields, "radium-worker-v4."), now),
    );
    const completed = await saveWorkerIdentity(directory, pending, identity);

    const result = await setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
      fetchImpl: enrollmentFetch(identity, now),
      now: () => now,
    });

    expect(result).toEqual(identity);
    const saved = await readWorkerState(directory);
    expect(saved?.identity).toEqual(identity);
    expect(saved?.requestId).not.toBe(completed.requestId);
  });

  it("re-enrollment setup discards a pending state for a different server without recovering it", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = reenrollFields(now);
    const pending = await createPendingState(
      directory,
      parseSetupCode(
        encodeSetup({ ...fields, serverUrl: "https://other.example" }, "radium-worker-v4."),
        now,
      ),
    );

    const result = await setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
      fetchImpl: enrollmentFetch(identity, now),
      now: () => now,
    });

    expect(result).toEqual(identity);
    const saved = await readWorkerState(directory);
    expect(saved?.identity).toEqual(identity);
    expect(saved?.requestId).not.toBe(pending.requestId);
    expect(saved?.setup.serverUrl).toBe(serverUrl);
  });

  it("re-enrollment setup refuses a recovered identity for a different Worker and keeps the pending state", async () => {
    const now = 2_000_000_000_000;
    const directory = await newStateDirectory();
    const fields = reenrollFields(now);
    const pending = await createPendingState(
      directory,
      parseSetupCode(encodeSetup(fields, "radium-worker-v4."), now),
    );

    await expect(
      setupWorker(directory, encodeSetup(fields, "radium-worker-v4."), {
        fetchImpl: recoveryFetch({ ...identity, workerId: "someone-else" }, now),
        now: () => now,
      }),
    ).rejects.toThrow("different Worker");
    const after = await readWorkerState(directory);
    expect(after?.requestId).toBe(pending.requestId);
    expect(after?.identity).toBeUndefined();
  });

  it("bounds authentication response bodies", async () => {
    const now = 2_000_000_000_000;
    const state = await enrolledState(now);
    const fetchImpl: WorkerFetch = async () => new Response(new Uint8Array(32 * 1024 + 1));
    await expect(requestMachineToken(state, { fetchImpl, now: () => now })).rejects.toThrow(
      "Worker authentication request failed",
    );
  });
});

async function verifyProof(
  proof: string,
  state: WorkerState,
  challengeId: string,
  now: number,
): Promise<void> {
  const { payload, protectedHeader } = await jwtVerify(
    proof,
    await importJWK(state.publicKey, "ES256"),
    { algorithms: ["ES256"], audience: serverUrl, currentDate: new Date(now) },
  );
  expect(protectedHeader.typ).toBe(proofType);
  expect(payload).toMatchObject({ challengeId, aud: serverUrl, iat: Math.floor(now / 1000) });
  expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(60);
}

/** The JSON of a setup code as the owner's browser builds it. */
function setupFields(now: number, expiresAt = now + 600_000) {
  return {
    version: 3,
    serverUrl,
    enrollmentId: "opaque-enrollment-selector",
    token: Buffer.alloc(32, 7).toString("base64url"),
    expiresAt,
    pairingId: Buffer.alloc(16, 1).toString("base64url"),
    secret: Buffer.alloc(32, 2).toString("base64url"),
    owner: {
      userId: "owner",
      keyId: Buffer.alloc(16, 3).toString("base64url"),
      fingerprint: "0123 4567 89ab cdef 0123 4567 89ab cdef",
      signingPublicKey: Buffer.alloc(32, 4).toString("base64url"),
    },
  };
}

function encodeSetup(fields: object, prefix = "radium-worker-v3."): string {
  return `${prefix}${Buffer.from(JSON.stringify(fields), "utf8").toString("base64url")}`;
}

/** The JSON of a v4 re-enrollment code as the owner's browser builds it, pinning `identity`. */
function reenrollFields(now: number, expiresAt = now + 600_000) {
  return {
    ...setupFields(now, expiresAt),
    version: 4,
    kind: "reenroll",
    workerId: identity.workerId,
  };
}

/** A minimal version-2 state file: unreadable now, but `forget` must still remove it. */
async function writePreviousBackendState(directory: string): Promise<Record<string, unknown>> {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const publicKey = await exportJWK(pair.publicKey);
  const state: Record<string, unknown> = {
    version: 2,
    credentialStoreMode: "file",
    setup: {
      version: 2,
      backendUrl: "https://radium.example",
      enrollmentId: "legacy-enrollment",
      expiresAt: 2_000_000_600_000,
    },
    requestId: "2f1dd46c-d9ee-4614-8f12-1ce8c9bec056",
    publicKey: { kty: "EC", crv: "P-256", x: publicKey.x, y: publicKey.y },
    identity: {
      workerId: "legacy-worker-id",
      keyId: "legacy-key-id",
      workspaceId: "legacy-workspace-id",
      identityEpoch: 1,
    },
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "worker-state.json"), `${JSON.stringify(state)}\n`, {
    mode: 0o600,
  });
  return state;
}

async function enrolledState(now: number): Promise<WorkerState> {
  const directory = await newStateDirectory();
  const pending = await createPendingState(
    directory,
    parseSetupCode(encodeSetup(setupFields(now)), now),
  );
  return saveWorkerIdentity(directory, pending, identity);
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function newStateDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "radium-worker-test-"));
  directories.push(directory);
  return join(directory, "state");
}

const identity: WorkerIdentity = {
  workerId: "worker-id",
  keyId: "key-id",
  workspaceId: "workspace-id",
  identityEpoch: 1,
};
