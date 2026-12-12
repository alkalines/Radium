import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import {
  localAiReportSchema,
  localAiCommandPayloadSchema,
  type LocalAiCommandPayload,
  type LocalAiReport,
} from "contracts/local-ai/contract";
import { LocalAiError } from "local-ai";
import type {
  EngineId,
  LocalAiSnapshot,
  ManagerPreflightInput,
  ModelInfo,
  OperationProgress,
  PreflightVerdict,
  PullRequest,
  RelocateRequest,
  ResolvedReference,
  ResidencyDesired,
} from "local-ai";
import type { ManagerOperationOptions } from "local-ai/manager";
import { localAiCommandStatement, sealBox, sign, toBase64Url, utf8 } from "radium-crypto";

import {
  environment,
  fakeTrust,
  until,
  WORKER_ID,
  WORKSPACE,
  type Environment,
  type User,
} from "../acp/test-pairing.js";
import { LocalAiConfig } from "./config.js";
import { LocalAiHost, type LocalAiManagerLike } from "./host.js";
import type { LocalAiClaim, LocalAiFinishInput, LocalAiTransport } from "./transport.js";

/*
 * The host against a fake manager and an in-memory transport, with real keys (`test-pairing.ts`
 * patterns): commands arrive sealed and owner-signed, and are refused before any engine action
 * unless every check in `signed.ts` passes.
 */

function modelInfo(engine: EngineId, modelId: string): ModelInfo {
  return { engine, modelId, capabilities: ["chat"], capabilitiesKnown: true, state: "unloaded" };
}

/** Records every manager call; snapshot/resolution state is what reports are built from. */
class FakeManager implements LocalAiManagerLike {
  pulls: (PullRequest & { clientId?: string; engine: EngineId })[] = [];
  loads: { engine: EngineId; modelId: string; opts?: ManagerOperationOptions }[] = [];
  unloads: { engine: EngineId; modelId: string; opts?: ManagerOperationOptions }[] = [];
  removes: { engine: EngineId; modelId: string; opts?: ManagerOperationOptions }[] = [];
  starts: { engine: EngineId; modelId?: string; opts?: ManagerOperationOptions }[] = [];
  stops: { engine: EngineId; modelId?: string; opts?: ManagerOperationOptions }[] = [];
  installs: { engine: EngineId; req: unknown }[] = [];
  uninstalls: { engine: EngineId; req: unknown }[] = [];
  relocates: (RelocateRequest & { clientId?: string })[] = [];
  resolveCalls: { reference: string; clientId?: string }[] = [];
  preflights: ManagerPreflightInput[] = [];
  residencyDesiredCalls: ResidencyDesired[] = [];
  snapshotCalls = 0;
  closeCount = 0;
  pullProgress: OperationProgress[] = [];
  pullHook: ((request: PullRequest & { clientId?: string }) => Promise<void>) | undefined;
  loadHook: (() => Promise<void>) | undefined;
  snapshotData: LocalAiSnapshot = {
    engines: [{ engine: "ollama", available: true, storeRoot: "/models/ollama" }],
    models: [],
    presets: [],
    catalogue: [],
    operations: [],
    actions: [],
    resolutions: [],
    preflights: [],
  };

  async snapshot(): Promise<LocalAiSnapshot> {
    this.snapshotCalls += 1;
    return structuredClone(this.snapshotData);
  }
  setResidencyDesired(desired: ResidencyDesired): void {
    this.residencyDesiredCalls.push({
      perModel: new Map(desired.perModel),
      budgets: new Map(desired.budgets),
    });
  }
  async pull(req: PullRequest & { clientId?: string; engine: EngineId }): Promise<ModelInfo> {
    this.pulls.push(req);
    for (const progress of this.pullProgress) req.onProgress?.(progress);
    await this.pullHook?.(req);
    return modelInfo(req.engine, req.reference);
  }
  async load(
    engine: EngineId,
    modelId: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo> {
    this.loads.push({ engine, modelId, opts });
    await this.loadHook?.();
    return modelInfo(engine, modelId);
  }
  async unload(
    engine: EngineId,
    modelId: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo> {
    this.unloads.push({ engine, modelId, opts });
    return modelInfo(engine, modelId);
  }
  async remove(engine: EngineId, modelId: string, opts?: ManagerOperationOptions): Promise<void> {
    this.removes.push({ engine, modelId, opts });
  }
  async start(
    engine: EngineId,
    modelId?: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo | null> {
    this.starts.push({ engine, modelId, opts });
    return modelId ? modelInfo(engine, modelId) : null;
  }
  async stop(
    engine: EngineId,
    modelId?: string,
    opts?: ManagerOperationOptions,
  ): Promise<ModelInfo | null> {
    this.stops.push({ engine, modelId, opts });
    return modelId ? modelInfo(engine, modelId) : null;
  }
  async install(engine: EngineId, req: { modelId?: string }): Promise<{ status: "installed" }> {
    this.installs.push({ engine, req });
    return { status: "installed" };
  }
  async uninstall(
    engine: EngineId,
    req: { modelId?: string; image?: string },
  ): Promise<{ status: "uninstalled" }> {
    this.uninstalls.push({ engine, req });
    return { status: "uninstalled" };
  }
  async resolveReference(reference: string, clientId?: string): Promise<ResolvedReference> {
    this.resolveCalls.push({ reference, clientId });
    const resolution: ResolvedReference = {
      reference,
      source: "engine-tag",
      gated: "unknown",
      variants: [{ id: "q4", sizeBytes: 100 }],
    };
    this.snapshotData.resolutions = [
      ...this.snapshotData.resolutions,
      ...(clientId ? [{ ...resolution, clientId }] : [resolution]),
    ];
    return resolution;
  }
  async preflight(input: ManagerPreflightInput): Promise<PreflightVerdict> {
    this.preflights.push(input);
    const verdict: PreflightVerdict = {
      reference: input.resolution.reference,
      servingEngines: [],
      footprintKnown: false,
      sufficiency: "unknown",
      hardwareKnown: false,
      evidence: [],
    };
    this.snapshotData.preflights = [
      ...this.snapshotData.preflights,
      ...(input.clientId ? [{ ...verdict, clientId: input.clientId }] : [verdict]),
    ];
    return verdict;
  }
  async relocate(req: RelocateRequest & { clientId?: string }): Promise<void> {
    this.relocates.push(req);
  }
  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

/** In-memory `LocalAiTransport`: serves assignments/claims and records receipts and reports. */
class FakeTransport implements LocalAiTransport {
  log: string[] = [];
  assignments: { id: string; clientId: string; kind: LocalAiClaim["kind"]; createdAt: number }[] =
    [];
  claims = new Map<string, LocalAiClaim>();
  receipts = new Map<string, LocalAiFinishInput>();
  reports: LocalAiReport[] = [];
  keepClaims = false;
  private listener: ((assignments: FakeTransport["assignments"]) => void) | undefined;

  commands: LocalAiTransport["commands"] = (receive) => {
    this.log.push("commands");
    this.listener = receive;
    queueMicrotask(() => receive([...this.assignments]));
    return () => {
      this.listener = undefined;
    };
  };

  add(claim: LocalAiClaim): void {
    this.claims.set(claim.commandId, claim);
    this.assignments = [
      ...this.assignments,
      { id: claim.commandId, clientId: claim.clientId, kind: claim.kind, createdAt: Date.now() },
    ];
    this.listener?.([...this.assignments]);
  }

  async claim({ commandId }: { commandId: string }): Promise<LocalAiClaim | null> {
    this.log.push(`claim:${commandId}`);
    const claim = this.claims.get(commandId) ?? null;
    if (!this.keepClaims) this.claims.delete(commandId);
    this.assignments = this.assignments.filter((assignment) => assignment.id !== commandId);
    return claim;
  }
  async finish(input: LocalAiFinishInput): Promise<void> {
    this.log.push(`finish:${input.commandId}`);
    this.receipts.set(input.commandId, input);
  }
  async recover(): Promise<void> {
    this.log.push("recover");
  }
  async report(input: LocalAiReport): Promise<void> {
    this.log.push("report");
    this.reports.push(input);
  }
}

let counter = 0;

/** An owner-signed, sealed claim as the server serves it after the atomic claim. */
async function signedClaim(
  env: Environment,
  payload: LocalAiCommandPayload,
  options: {
    signer?: User;
    issuedAt?: number;
    clientId?: string;
    commandId?: string;
  } = {},
): Promise<LocalAiClaim> {
  const signer = options.signer ?? env.owner;
  const clientId = options.clientId ?? `client-${++counter}`;
  const box = await sealBox({
    recipientPublicKey: env.worker.enc.publicKey,
    plaintext: utf8(
      JSON.stringify({ v: 1, issuedAt: options.issuedAt ?? Date.now(), command: payload }),
    ),
    aad: {
      table: "local_ai_commands",
      workspace: WORKSPACE,
      parent: "",
      record: clientId,
      field: "payload",
    },
    pad: "content",
  });
  const signature = await sign(
    signer.sign.seed,
    localAiCommandStatement({
      workspaceId: WORKSPACE,
      workerId: WORKER_ID,
      kind: payload.kind,
      clientId,
      payload: box,
    }),
  );
  return {
    commandId: options.commandId ?? `cmd-${clientId}`,
    clientId,
    kind: payload.kind,
    signed: {
      clientId,
      payload: toBase64Url(box),
      signature: toBase64Url(signature),
      signerKeyId: signer.keyId,
    },
  };
}

const hosts: LocalAiHost[] = [];
const directories: string[] = [];

function fakeSudoStore(initial: string | null = null) {
  const store = {
    value: initial,
    load: async (): Promise<string | null> => store.value,
    save: async (password: string): Promise<void> => {
      store.value = password;
    },
    clear: async (): Promise<void> => {
      store.value = null;
    },
  };
  return store;
}

async function setup(stateDirectory?: string) {
  const env = await environment();
  const transport = new FakeTransport();
  const manager = new FakeManager();
  const host = new LocalAiHost(transport, fakeTrust(env), manager, { stateDirectory });
  hosts.push(host);
  return { env, transport, manager, host };
}

async function start(transport: FakeTransport, host: LocalAiHost): Promise<void> {
  host.setAvailable(true);
  await until(() => transport.reports.length >= 1);
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const pullPayload: LocalAiCommandPayload = {
  kind: "pull",
  engine: "ollama",
  reference: "llama3.1:8b",
};

describe("LocalAiHost", () => {
  it("only accepts an explicit owner-signed Docker daemon action without a model", async () => {
    const command = { kind: "start", engine: "hipfire", dockerAction: "start" } as const;
    expect(
      localAiCommandPayloadSchema.safeParse({ ...command, engine: "vllm-docker" }).success,
    ).toBe(false);
    expect(localAiCommandPayloadSchema.safeParse({ ...command, modelId: "test" }).success).toBe(
      false,
    );
    expect(
      localAiCommandPayloadSchema.safeParse({ kind: "start", engine: "hipfire" }).success,
    ).toBe(false);
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const forbidden = await signedClaim(env, command, { signer: env.member });
    transport.add(forbidden);
    await until(() => transport.receipts.has(forbidden.commandId));
    expect(manager.starts).toEqual([]);
    const claim = await signedClaim(env, command);
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(manager.starts).toMatchObject([
      {
        engine: "hipfire",
        modelId: undefined,
        opts: { profile: { engine: "hipfire", runMode: "docker" }, dockerAction: "start" },
      },
    ]);
  });
  it("refuses a forged claim with LOCAL_AI_UNSIGNED and no engine action", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const claim = await signedClaim(env, pullPayload);
    claim.signed.signature = toBase64Url(await sign(env.member.sign.seed, utf8("forged")));
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toEqual({
      commandId: claim.commandId,
      status: "failed",
      error: "LOCAL_AI_UNSIGNED",
    });
    expect(manager.pulls).toEqual([]);
    expect(manager.loads).toEqual([]);
  });

  it("refuses a member signer with LOCAL_AI_FORBIDDEN and no engine action", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const claim = await signedClaim(env, pullPayload, { signer: env.member });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toMatchObject({
      status: "failed",
      error: "LOCAL_AI_FORBIDDEN",
    });
    expect(manager.pulls).toEqual([]);
  });

  it("refuses an expired claim with LOCAL_AI_EXPIRED", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const claim = await signedClaim(env, pullPayload, { issuedAt: Date.now() - 16 * 60_000 });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toMatchObject({
      status: "failed",
      error: "LOCAL_AI_EXPIRED",
    });
    expect(manager.pulls).toEqual([]);
  });

  it("executes a replayed presentation only once: the second is LOCAL_AI_REPLAYED", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    transport.keepClaims = true;
    const first = await signedClaim(env, pullPayload, {
      clientId: "replay-client",
      commandId: "cmd-first",
    });
    transport.add(first);
    await until(() => transport.receipts.has("cmd-first"));
    expect(transport.receipts.get("cmd-first")).toMatchObject({ status: "done" });
    expect(manager.pulls).toHaveLength(1);

    transport.add({ ...first, commandId: "cmd-second" });
    await until(() => transport.receipts.has("cmd-second"));
    expect(transport.receipts.get("cmd-second")).toMatchObject({
      status: "failed",
      error: "LOCAL_AI_REPLAYED",
    });
    expect(manager.pulls).toHaveLength(1);
  });

  it("runs an owner-signed pull once and reports progress during it", async () => {
    const { env, transport, manager, host } = await setup();
    manager.pullProgress = [{ state: "running", progressPercent: 50 }];
    // Hold the pull until a progress-driven report has actually been delivered.
    manager.pullHook = async () => {
      const before = transport.reports.length;
      await until(() => transport.reports.length > before);
    };
    await start(transport, host);
    const claim = await signedClaim(env, pullPayload);
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toMatchObject({ status: "done" });
    expect(manager.pulls).toHaveLength(1);
    expect(manager.pulls[0]).toMatchObject({
      engine: "ollama",
      reference: "llama3.1:8b",
      clientId: claim.clientId,
    });
    expect(transport.reports.length).toBeGreaterThan(1);
    for (const report of transport.reports)
      expect(localAiReportSchema.safeParse(report).success).toBe(true);
  });

  it("a failed command's receipt carries the engine excerpt beside its fixed code", async () => {
    const { env, transport, manager, host } = await setup();
    manager.loadHook = async () => {
      throw new LocalAiError("LOCAL_AI_FAILED", [
        "unknown architecture 'deepseek2-ocr': not supported by this llama.cpp build",
      ]);
    };
    await start(transport, host);
    const claim = await signedClaim(env, {
      kind: "load",
      engine: "docker-model-runner",
      modelId: "ai/broken-ocr",
    });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toEqual({
      commandId: claim.commandId,
      status: "failed",
      error: "LOCAL_AI_FAILED",
      detail: ["unknown architecture 'deepseek2-ocr': not supported by this llama.cpp build"],
    });
  });

  it("recovers exactly once before the first commands read", async () => {
    const { transport, host } = await setup();
    await start(transport, host);
    expect(transport.log.indexOf("recover")).toBeGreaterThanOrEqual(0);
    expect(transport.log.indexOf("recover")).toBeLessThan(transport.log.indexOf("commands"));
    host.refresh();
    await until(() => transport.reports.length >= 2);
    expect(transport.log.filter((entry) => entry === "recover")).toHaveLength(1);
  });

  it("does not claim while unavailable, and claims the pending command on reconnect", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    host.setAvailable(false);
    const claim = await signedClaim(env, pullPayload);
    transport.add(claim);
    await nextMacrotask();
    await nextMacrotask();
    expect(transport.log.some((entry) => entry.startsWith("claim:"))).toBe(false);
    expect(manager.pulls).toEqual([]);

    host.setAvailable(true);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toMatchObject({ status: "done" });
    expect(manager.pulls).toHaveLength(1);
  });

  it("closes the manager exactly once across repeated closes", async () => {
    const { transport, manager, host } = await setup();
    await start(transport, host);
    await host.close();
    await host.close();
    expect(manager.closeCount).toBe(1);
  });

  it("saves retune profiles and configure declarations/roots machine-locally, with no engine action", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-local-ai-"));
    directories.push(directory);
    const { env, transport, manager, host } = await setup(directory);
    await start(transport, host);

    const retune = await signedClaim(env, {
      kind: "retune",
      profile: {
        engine: "ollama",
        contextLength: 8192,
        residency: { mode: "manual" },
        residentBudget: { maxModels: 2 },
      },
      modelId: "llama3.1:8b",
    });
    transport.add(retune);
    await until(() => transport.receipts.has(retune.commandId));
    expect(transport.receipts.get(retune.commandId)).toMatchObject({ status: "done" });
    expect(manager.pulls).toEqual([]);
    expect(manager.loads).toEqual([]);
    // The retune pushed the rebuilt residency desire to the manager.
    expect(manager.residencyDesiredCalls.at(-1)?.budgets.get("ollama")).toEqual({ maxModels: 2 });
    expect(manager.residencyDesiredCalls.at(-1)?.perModel.get("ollama:llama3.1:8b")).toEqual({
      mode: "manual",
    });

    const configureRoot = await signedClaim(env, {
      kind: "configure",
      engine: "ollama",
      storeRoot: "/data/models",
    });
    transport.add(configureRoot);
    await until(() => transport.receipts.has(configureRoot.commandId));

    const configureImage = await signedClaim(env, {
      kind: "configure",
      engine: "custom-image",
      declaration: {
        id: "ocr-1",
        image: "example/ocr:latest",
        argv: ["--serve"],
        port: 8333,
        healthPath: "/health",
        capabilities: ["ocr"],
        envNames: [],
        endpointKind: "custom",
      },
    });
    transport.add(configureImage);
    await until(() => transport.receipts.has(configureImage.commandId));
    expect(transport.receipts.get(configureImage.commandId)).toMatchObject({ status: "done" });

    const config = await LocalAiConfig.open(directory);
    expect(config.profileFor("ollama", "llama3.1:8b")?.contextLength).toBe(8192);
    expect(config.engineStoreRoot("ollama")).toBe("/data/models");
    expect(config.customImages.map((entry) => entry.id)).toEqual(["ocr-1"]);
    const mirrored: unknown = JSON.parse(
      await readFile(join(directory, "custom-images.json"), "utf8"),
    );
    expect(mirrored).toMatchObject([{ id: "ocr-1", image: "example/ocr:latest" }]);
  });

  it("carries a stored Docker run mode into model operations", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-local-ai-"));
    directories.push(directory);
    const { env, transport, manager, host } = await setup(directory);
    await start(transport, host);

    const retune = await signedClaim(env, {
      kind: "retune",
      profile: { engine: "ollama", runMode: "docker", image: "example/ollama:1" },
    });
    transport.add(retune);
    await until(() => transport.receipts.has(retune.commandId));
    expect(transport.receipts.get(retune.commandId)).toMatchObject({ status: "done" });

    const load = await signedClaim(env, {
      kind: "load",
      engine: "ollama",
      modelId: "llama3.1:8b",
    });
    transport.add(load);
    await until(() => transport.receipts.has(load.commandId));
    expect(transport.receipts.get(load.commandId)).toMatchObject({ status: "done" });
    expect(manager.loads).toHaveLength(1);
    expect(manager.loads[0]?.opts?.profile).toMatchObject({
      engine: "ollama",
      runMode: "docker",
      image: "example/ollama:1",
    });
  });

  it("runs resolve and preflight on the Worker and reports their bounded results", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);

    const resolve = await signedClaim(env, { kind: "resolve", reference: "llama3.1:8b" });
    transport.add(resolve);
    await until(() => transport.receipts.has(resolve.commandId));
    expect(transport.receipts.get(resolve.commandId)).toMatchObject({ status: "done" });
    expect(manager.resolveCalls).toEqual([
      { reference: "llama3.1:8b", clientId: resolve.clientId },
    ]);
    await until(() =>
      transport.reports.some((report) =>
        report.resolutions.some((entry) => entry.clientId === resolve.clientId),
      ),
    );

    const preflight = await signedClaim(env, {
      kind: "preflight",
      reference: "llama3.1:8b",
      variant: "q4",
    });
    transport.add(preflight);
    await until(() => transport.receipts.has(preflight.commandId));
    expect(transport.receipts.get(preflight.commandId)).toMatchObject({ status: "done" });
    expect(manager.preflights).toHaveLength(1);
    expect(manager.preflights[0]?.resolution.reference).toBe("llama3.1:8b");
    expect(manager.preflights[0]?.variant?.id).toBe("q4");
    await until(() =>
      transport.reports.some((report) =>
        report.preflights.some((entry) => entry.clientId === preflight.clientId),
      ),
    );
  });

  it("a signed refresh re-scans and reports fresh state with no engine action", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const snapshotsBefore = manager.snapshotCalls;
    const reportsBefore = transport.reports.length;

    const claim = await signedClaim(env, { kind: "refresh" });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toMatchObject({ status: "done" });
    // The terminal report rebuilt the snapshot (a fresh scan) and was delivered…
    expect(manager.snapshotCalls).toBeGreaterThan(snapshotsBefore);
    await until(() => transport.reports.length > reportsBefore);
    const fresh = transport.reports.at(-1);
    expect(fresh?.engines).toEqual([
      { engine: "ollama", available: true, storeRoot: "/models/ollama" },
    ]);
    // …with no mutating engine operation behind it.
    expect(manager.pulls).toEqual([]);
    expect(manager.loads).toEqual([]);
    expect(manager.installs).toEqual([]);
    expect(manager.uninstalls).toEqual([]);
  });

  it("a forged refresh is refused with no scan", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const snapshotsBefore = manager.snapshotCalls;

    const claim = await signedClaim(env, { kind: "refresh" });
    claim.signed.signature = toBase64Url(await sign(env.member.sign.seed, utf8("forged")));
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toMatchObject({
      status: "failed",
      error: "LOCAL_AI_UNSIGNED",
    });
    expect(manager.snapshotCalls).toBe(snapshotsBefore);
  });
});

describe("LocalAiConfig", () => {
  it("treats a corrupt file as empty, prefers exact profiles, and persists both files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-local-ai-config-"));
    directories.push(directory);
    await writeFile(join(directory, "local-ai-config.json"), "not json", "utf8");

    const config = await LocalAiConfig.open(directory);
    expect(config.profiles).toEqual([]);
    await config.saveProfile({ engine: "ollama", contextLength: 111 });
    await config.saveProfile({ engine: "ollama", contextLength: 222 }, "model-1");
    expect(config.profileFor("ollama", "model-1")?.contextLength).toBe(222);
    expect(config.profileFor("ollama", "other")?.contextLength).toBe(111);
    expect(config.profileFor("ollama")?.contextLength).toBe(111);

    await config.saveCustomImage({
      id: "ocr-1",
      image: "example/ocr:latest",
      argv: [],
      port: 8333,
      healthPath: "/health",
      capabilities: ["ocr"],
      envNames: [],
      endpointKind: "custom",
    });

    const reopened = await LocalAiConfig.open(directory);
    expect(reopened.profileFor("ollama", "model-1")?.contextLength).toBe(222);
    expect(reopened.customImages.map((entry) => entry.id)).toEqual(["ocr-1"]);
    const mirrored: unknown = JSON.parse(
      await readFile(join(directory, "custom-images.json"), "utf8"),
    );
    expect(mirrored).toMatchObject([{ id: "ocr-1" }]);
  });

  it("install carries an ephemeral sudo runner and never exposes the password", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const secret = "correct-horse-battery-staple";
    const claim = await signedClaim(env, {
      kind: "install",
      engine: "vllm-docker",
      image: "vllm/vllm-openai:unlimited-ocr",
      sudoPassword: secret,
    });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    expect(manager.installs).toHaveLength(1);
    expect(manager.installs[0]?.engine).toBe("vllm-docker");
    const req = manager.installs[0]?.req as {
      image?: string;
      runPrivileged?: unknown;
    };
    expect(req.image).toBe("vllm/vllm-openai:unlimited-ocr");
    expect(typeof req.runPrivileged).toBe("function");
    // The recorded manager request (and every report/receipt) contains no password text.
    expect(JSON.stringify(manager.installs)).not.toContain(secret);
    expect(JSON.stringify(transport.reports)).not.toContain(secret);
    expect(JSON.stringify([...transport.receipts.values()])).not.toContain(secret);
  });

  it("install carries the pop-up's run mode over any stored profile", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-local-ai-"));
    directories.push(directory);
    const { env, transport, manager, host } = await setup(directory);
    await start(transport, host);
    const retune = await signedClaim(env, {
      kind: "retune",
      profile: { engine: "ollama", runMode: "binary" },
    });
    transport.add(retune);
    await until(() => transport.receipts.has(retune.commandId));
    expect(transport.receipts.get(retune.commandId)?.status).toBe("done");

    const claim = await signedClaim(env, {
      kind: "install",
      engine: "ollama",
      runMode: "docker",
    });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    expect(manager.installs[0]?.req).toMatchObject({ runMode: "docker" });
  });

  it("uninstall carries the stored Docker run mode and image", async () => {
    const directory = await mkdtemp(join(tmpdir(), "radium-local-ai-"));
    directories.push(directory);
    const { env, transport, manager, host } = await setup(directory);
    await start(transport, host);
    const retune = await signedClaim(env, {
      kind: "retune",
      profile: { engine: "hipfire", runMode: "docker", image: "example/hipfire:1" },
    });
    transport.add(retune);
    await until(() => transport.receipts.has(retune.commandId));
    expect(transport.receipts.get(retune.commandId)?.status).toBe("done");

    const claim = await signedClaim(env, { kind: "uninstall", engine: "hipfire" });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    expect(manager.uninstalls).toHaveLength(1);
    expect(manager.uninstalls[0]?.req).toMatchObject({
      runMode: "docker",
      image: "example/hipfire:1",
    });
  });

  it("install without a password gets no privileged runner", async () => {
    const { env, transport, manager, host } = await setup();
    await start(transport, host);
    const claim = await signedClaim(env, { kind: "install", engine: "ollama" });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    const req = manager.installs[0]?.req as { runPrivileged?: unknown };
    expect(req.runPrivileged).toBeUndefined();
  });

  it("set-sudo-credential stores on the machine and reports only presence", async () => {
    const env = await environment();
    const transport = new FakeTransport();
    const manager = new FakeManager();
    const sudo = fakeSudoStore();
    const host = new LocalAiHost(transport, fakeTrust(env), manager, { sudoCredentials: sudo });
    hosts.push(host);
    await start(transport, host);
    expect(transport.reports.at(-1)?.sudoCredentialStored).toBe(false);

    const secret = "stored-sudo-secret";
    const claim = await signedClaim(env, { kind: "set-sudo-credential", sudoPassword: secret });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    expect(sudo.value).toBe(secret);
    await until(() => transport.reports.at(-1)?.sudoCredentialStored === true);
    expect(JSON.stringify(transport.reports)).not.toContain(secret);
    expect(JSON.stringify([...transport.receipts.values()])).not.toContain(secret);
  });

  it("clear-sudo-credential removes the stored password", async () => {
    const env = await environment();
    const transport = new FakeTransport();
    const manager = new FakeManager();
    const sudo = fakeSudoStore("stored-secret");
    const host = new LocalAiHost(transport, fakeTrust(env), manager, { sudoCredentials: sudo });
    hosts.push(host);
    await start(transport, host);

    const claim = await signedClaim(env, { kind: "clear-sudo-credential" });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    expect(sudo.value).toBeNull();
  });

  it("an install without its own password uses the stored credential", async () => {
    const env = await environment();
    const transport = new FakeTransport();
    const manager = new FakeManager();
    const sudo = fakeSudoStore("stored-secret");
    const host = new LocalAiHost(transport, fakeTrust(env), manager, { sudoCredentials: sudo });
    hosts.push(host);
    await start(transport, host);

    const claim = await signedClaim(env, { kind: "install", engine: "ollama" });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    const req = manager.installs[0]?.req as { runPrivileged?: unknown };
    expect(typeof req.runPrivileged).toBe("function");
  });

  it("a one-time install password takes precedence and never replaces the stored credential", async () => {
    const env = await environment();
    const transport = new FakeTransport();
    const manager = new FakeManager();
    const sudo = fakeSudoStore("stored-secret");
    const host = new LocalAiHost(transport, fakeTrust(env), manager, { sudoCredentials: sudo });
    hosts.push(host);
    await start(transport, host);

    const claim = await signedClaim(env, {
      kind: "install",
      engine: "ollama",
      sudoPassword: "one-time-secret",
    });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)?.status).toBe("done");
    const req = manager.installs[0]?.req as { runPrivileged?: unknown };
    expect(typeof req.runPrivileged).toBe("function");
    expect(sudo.value).toBe("stored-secret");
    expect(JSON.stringify(transport.reports)).not.toContain("one-time-secret");
  });

  it("set-sudo-credential without a credential store is unsupported", async () => {
    const { env, transport, host } = await setup();
    await start(transport, host);
    const claim = await signedClaim(env, {
      kind: "set-sudo-credential",
      sudoPassword: "nowhere-to-store",
    });
    transport.add(claim);
    await until(() => transport.receipts.has(claim.commandId));
    expect(transport.receipts.get(claim.commandId)).toMatchObject({
      status: "failed",
      error: "LOCAL_AI_UNSUPPORTED",
    });
  });
});
