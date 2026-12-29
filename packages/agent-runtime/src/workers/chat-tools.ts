import type { CodeModeInteractions } from "chatroom/tools/code-mode-runtime";
import type { SkillSourcePort } from "chatroom";
import { type ToolApprovalConfiguration, type ToolSet, tool } from "ai";
import { type ChatWorkerGrant, validChatWorkerDirectory } from "contracts/worker/chat-tools";
import {
  parseWorkerToolInput,
  sameWorkerToolOperation,
  type WorkerApprovalSignature,
  type WorkerChatStage,
  type WorkerChatTool,
  type WorkerEditResult,
  workerChatTaskRequestId,
  workerEditResultSchema,
  WORKER_GRANT_TTL_MS,
  type WorkerInstruction,
  workerSkillResultSchema,
  WORKER_SKILL_TIMEOUT_MS,
  type SkillReadOperation,
  WORKER_SEALED_REQUEST_PLAINTEXT_BYTES,
  type WorkerSealedTaskRequest,
  workerTaskAad,
  type WorkerToolAuthorization,
  workerToolInputSchemas,
} from "contracts/worker/tasks";
import { and, eq } from "drizzle-orm";
import { buildAad, openRequestSender, openSym, pad, toBase64Url, utf8 } from "radium-crypto";

import { chatMemberIds, type ChatWorkspace } from "chatroom/chats/access";
import { chatKeyIsStale } from "chatroom/chats/keys";
import { e2eeChatKeys, type ChatRow } from "platform/db/schema/chats";
import { workers } from "platform/db/schema/workers";
import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { certifiedWorkerKeys } from "./keys";
import { sandboxCapability, lastSeen } from "./presence";
import { dispatchSealedTask, waitForSealedOutcome } from "./tasks";

/*
 * The Chatroom's built-in Worker tools for one turn (`worker_read`, `worker_edit`,
 * `worker_create`, `worker_bash`). Every stage is sealed to the chat's paired Worker with the
 * user's authorization (approval signature over the exact input JSON for Edit/Create/Bash, the
 * chat's standing grant for Read) and its result is opened in memory with the request key. The
 * server never runs anything itself and never sees a result the Worker did not seal to it.
 */

/** Returned by every Worker tool when the chat has no usable Worker directory; nothing is sent. */
const DIRECTORY_UNAVAILABLE = {
  ok: false,
  code: "WORKER_DIRECTORY_UNAVAILABLE",
  message: "Worker has not reported a working directory; update/restart the Worker.",
};

/**
 * A sandbox-target call on a Worker whose reported sandbox capability is unavailable; nothing
 * is dispatched and nothing falls back to host execution (the owner asked for isolation).
 */
const SANDBOX_UNAVAILABLE_RESULT = {
  ok: false,
  code: "SANDBOX_UNAVAILABLE",
  message:
    "Docker Sandbox execution is not available on this Worker. The call was not run on the host.",
};

/** A Read without the owner's signed standing grant; nothing is dispatched. */
const GRANT_MISSING = {
  ok: false,
  code: "WORKER_GRANT_MISSING",
  message: "Open this chat unlocked to authorize the Worker.",
};

/** An approved Edit/Create/Bash call without the user's approval signature; nothing is sent. */
const APPROVAL_UNSIGNED = {
  ok: false,
  code: "WORKER_APPROVAL_UNSIGNED",
  message:
    "This call was approved without a signature from an unlocked device. Unlock this device and ask the agent to try again.",
};

/** A call/stage this chat dispatched before; its result was sealed to an earlier request key. */
const ALREADY_EXECUTED = {
  ok: false,
  code: "WORKER_ALREADY_EXECUTED",
  message:
    "This tool call was already sent to the Worker. Do not retry it; inspect its effect instead.",
};

/** HKDF label of the AI SDK approval replay-guard key; separates it from other uses of the secret. */
const APPROVAL_REPLAY_GUARD_LABEL = "radium/v1/chat-tool-approval-replay-guard";

/** The chat key epoch a Worker seals receipts to, with the proofs it verifies itself. */
type ReceiptKey = {
  e2eeId: string;
  epoch: number;
  publicKey: Uint8Array;
  keyId: string;
  suite: number;
  signerKeyId: string;
  signature: Uint8Array;
  bindingSignature: Uint8Array;
  scope: "personal" | "shared" | "workspace";
  creatorId: string;
  members: string[];
};

/**
 * How this turn reaches its Worker: `sealed` to the Worker's certified encryption key with the
 * chat key epoch receipts go to, or `blocked` with the reason every Worker tool reports.
 */
type WorkerChatTransport =
  | { kind: "sealed"; keyId: string; encryptionPublicKey: Uint8Array; receipt: ReceiptKey }
  | { kind: "blocked"; code: string; message: string };

/**
 * The chat's current key epoch as a receipt recipient, or `null` (the call is blocked, never
 * sealed to an unproven key) when the key is stale, unsigned or unbound, or its bound shared
 * members differ from the chat's current members.
 */
async function chatReceiptKey(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
): Promise<ReceiptKey | null> {
  if (await chatKeyIsStale(db, chat, workspace)) return null;
  const [key] = await db
    .select()
    .from(e2eeChatKeys)
    .where(and(eq(e2eeChatKeys.chatId, chat.id), eq(e2eeChatKeys.epoch, chat.keyEpoch)));
  if (!key?.signerKeyId || !key.signature || !key.bindingSignature) return null;

  let members: string[] = [];
  if (chat.scope === "shared") {
    // Additions or removals since binding need a fresh bound epoch before anything is sealed.
    const current = await chatMemberIds(db, chat.id);
    const bound = [...new Set(key.bindingMembers ?? [])].sort();
    if (
      !key.bindingMembers ||
      current.length !== bound.length ||
      current.some((member, index) => member !== bound[index])
    ) {
      return null;
    }
    members = bound;
  } else if (key.bindingMembers?.length) {
    return null;
  }
  return {
    e2eeId: chat.e2eeId,
    epoch: key.epoch,
    publicKey: key.publicKey,
    keyId: key.keyId,
    suite: key.suite,
    signerKeyId: key.signerKeyId,
    signature: key.signature,
    bindingSignature: key.bindingSignature,
    scope: chat.scope,
    creatorId: chat.userId,
    members,
  };
}

async function resolveTransport(
  db: Database,
  chat: ChatRow,
  workspace: ChatWorkspace,
  workerId: string,
): Promise<WorkerChatTransport> {
  const keys = await certifiedWorkerKeys(db, workspace, workerId);
  if (!keys) {
    return {
      kind: "blocked",
      code: "WORKER_NOT_PAIRED",
      message: "Pair this Worker before using it in this workspace.",
    };
  }
  const receipt = await chatReceiptKey(db, chat, workspace);
  if (!receipt) {
    return {
      kind: "blocked",
      code: "CHAT_KEY_UNAVAILABLE",
      message: "This chat's key must be rotated before the Worker can be used.",
    };
  }
  return {
    kind: "sealed",
    keyId: keys.keyId,
    encryptionPublicKey: keys.encryptionPublicKey,
    receipt,
  };
}

/**
 * AI SDK approval replay guard (`experimental_toolApprovalSecret`), bound to this owner, chat,
 * Worker, directory and tool selection. It only lets the SDK reject forged approval responses; the
 * Worker authorizes execution from the user's signature. Derived from `BETTER_AUTH_SECRET` under a
 * dedicated HKDF label.
 */
async function scopedWorkerSecret(
  secret: string,
  scope: {
    userId: string;
    workspaceId: string;
    chatId: string;
    workerId: string;
    directory: string;
    tools: string[];
    executionTarget: string;
  },
  label = APPROVAL_REPLAY_GUARD_LABEL,
): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: encoder.encode(label),
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  const context = JSON.stringify([
    "radium-worker-chat-approval-v1",
    scope.userId,
    scope.workspaceId,
    scope.chatId,
    scope.workerId,
    scope.directory,
    [...scope.tools].sort(),
    scope.executionTarget,
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(context)));
}

/**
 * Code Mode prompt persistence that turns signed approvals into {@link WorkerApprovalSignature}s
 * for the Worker tools. The browser signs `JSON.stringify` of the call input the prompt shows
 * (`CodeModeCall.input`); this records that same text when the prompt opens, so the signed input
 * never round-trips through storage. Should the two texts ever differ, the Worker refuses the call.
 */
export function workerCodeModeInteractions(
  base: CodeModeInteractions,
  approvals: Map<string, WorkerApprovalSignature>,
): CodeModeInteractions {
  const presented = new Map<string, { callId: string; input: string | undefined }>();
  return {
    open: async (kind, callId, input) => {
      const id = await base.open(kind, callId, input);
      presented.set(id, { callId, input: JSON.stringify(input) });
      return id;
    },
    response: async (id) => {
      const response = await base.response(id);
      const call = presented.get(id);
      if (
        response?.kind === "approval" &&
        response.approved &&
        response.signature &&
        call?.input !== undefined
      ) {
        approvals.set(call.callId, { ...response.signature, input: call.input });
      }
      return response;
    },
    close: async (id) => {
      presented.delete(id);
      await base.close(id);
    },
  };
}

/** Model-facing form of a Worker result: its JSON output object, with failure codes preserved. */
function toolOutput(result: WorkerEditResult): Record<string, unknown> {
  if (result.output) {
    try {
      const output: unknown = JSON.parse(result.output);
      if (output && typeof output === "object" && !Array.isArray(output)) {
        return result.ok
          ? (output as Record<string, unknown>)
          : { ...output, ok: false, code: result.code };
      }
    } catch {
      // A malformed receipt must never advance to apply.
    }
  }
  return result.ok
    ? { ok: false, code: "INVALID_WORKER_OUTPUT" }
    : { ok: false, code: result.code };
}

function outcomeUnknown(taskId: string) {
  return {
    ok: false,
    code: "WORKER_OUTCOME_UNKNOWN",
    taskId,
    message:
      "The Worker did not return a result. It may be disconnected or the task may still run. Do not retry this operation; inspect its outcome first.",
  };
}

/** The Worker tools of one turn, with the approval settings `streamText` needs for them. */
export type WorkerChatTools = {
  instructionKey?: Uint8Array;
  skills?: SkillSourcePort;
  tools: ToolSet;
  toolApproval: ToolApprovalConfiguration<ToolSet, unknown>;
  /** Set when some tool needs approval; see {@link approvalSecret}. */
  approvalSecret?: Uint8Array;
};

const NO_WORKER_TOOLS: WorkerChatTools = { tools: {}, toolApproval: {} };

/**
 * Builds the chat's Worker tools for the user's turn. Only the workspace owner's turns get them:
 * Worker configuration and dispatch are owner-only, so another user's turn in a shared chat runs
 * without them. Without a usable directory or a `blocked` transport the selected tools are still
 * exposed but answer a fixed failure without approval prompts or dispatch.
 */
export async function buildWorkerChatTools(
  deps: { db: Database; kv: Kv; bus: Bus; authSecret: string },
  scope: {
    chat: ChatRow;
    workspace: ChatWorkspace;
    userId: string;
    /** Approval signatures by tool call id: the request's, plus Code Mode answers as they arrive. */
    approvals: Map<string, WorkerApprovalSignature>;
    onInstructions?: (entries: WorkerInstruction[]) => void;
  },
): Promise<WorkerChatTools> {
  const { db } = deps;
  const { chat, workspace, userId, approvals } = scope;
  const selected = chat.workerTools ?? [];
  const workerId = chat.workerId;
  if (workerId === null || selected.length === 0 || workspace.ownerId !== userId) {
    return NO_WORKER_TOOLS;
  }

  const [worker] = await db
    .select({ status: workers.status })
    .from(workers)
    .where(and(eq(workers.id, workerId), eq(workers.workspaceId, workspace.id)));
  const transport: WorkerChatTransport =
    worker?.status === "active"
      ? await resolveTransport(db, chat, workspace, workerId)
      : { kind: "blocked", code: "WORKER_REVOKED", message: "This chat's Worker was revoked." };
  const directory =
    chat.workerDirectory !== null && validChatWorkerDirectory(chat.workerDirectory)
      ? chat.workerDirectory
      : null;
  const grant: ChatWorkerGrant | null = chat.workerGrant;
  // The chat's stored target (absent/`host` = host execution, never a sandbox). A sandbox
  // target on a Worker that does not currently report an available sandbox never dispatches:
  // every tool answers the fixed unavailable result instead of falling back to the host.
  const executionTarget: "host" | "sandbox" =
    chat.workerExecutionTarget === "sandbox" ? "sandbox" : "host";
  const sandboxUnavailable =
    executionTarget === "sandbox" &&
    (await sandboxCapability(deps.kv, [workerId])).get(workerId)?.available !== true;
  const usable = directory !== null && transport.kind === "sealed" && !sandboxUnavailable;

  const tools: ToolSet = {};
  const toolApproval: ToolApprovalConfiguration<ToolSet, unknown> = {};
  let writesQueue: Promise<unknown> = Promise.resolve();

  function unavailable() {
    if (sandboxUnavailable) return SANDBOX_UNAVAILABLE_RESULT;
    if (transport.kind === "blocked") {
      return { ok: false, code: transport.code, message: transport.message };
    }
    return DIRECTORY_UNAVAILABLE;
  }

  /** Authorization for one call: the grant for Read, else the user's approval signature. */
  function authorization(
    kind: WorkerChatTool,
    toolCallId: string,
    input: string,
  ): WorkerToolAuthorization | null {
    if (kind === "read") {
      if (!grant?.tools.includes("read")) return null;
      return {
        kind: "grant",
        tools: grant.tools,
        skillScopes: grant.skillScopes,
        issuedAt: grant.issuedAt,
        signature: grant.signature,
        signerKeyId: grant.signerKeyId,
      };
    }
    const approval = approvals.get(toolCallId);
    if (!approval) return null;
    // The user signed the input they saw; it must describe the same operation as this call (key
    // order or schema defaults may differ). The Worker derives the operation from it again.
    const signed = parseWorkerToolInput(kind, approval.input);
    const called = parseWorkerToolInput(kind, input);
    if (!signed || !called || !sameWorkerToolOperation(signed, called)) return null;
    return { kind: "approval", ...approval };
  }

  /** Seals one stage to the Worker, dispatches it and opens its request-key result. */
  async function executeSealed(
    kind: WorkerChatTool,
    toolCallId: string,
    stage: WorkerChatStage,
    input: string,
    signal?: AbortSignal,
    skill?: SkillReadOperation,
  ): Promise<Record<string, unknown>> {
    if (transport.kind !== "sealed" || directory === null || workerId === null) {
      return unavailable();
    }
    if (
      executionTarget === "sandbox" &&
      skill?.scope !== "user" &&
      (await sandboxCapability(deps.kv, [workerId])).get(workerId)?.available !== true
    ) {
      return SANDBOX_UNAVAILABLE_RESULT;
    }
    const auth = authorization(kind, toolCallId, input);
    if (!auth) return kind === "read" ? GRANT_MISSING : APPROVAL_UNSIGNED;

    const { receipt } = transport;
    const request: WorkerSealedTaskRequest = {
      v: 1,
      workspaceId: workspace.id,
      chatId: chat.id,
      workerId,
      directory,
      tool: kind,
      toolCallId,
      stage,
      ...(executionTarget === "sandbox" ? { executionTarget } : {}),
      authorization: auth,
      ...(auth.kind === "grant" ? { input } : {}),
      receipt: {
        e2eeId: receipt.e2eeId,
        epoch: receipt.epoch,
        publicKey: toBase64Url(receipt.publicKey),
        keyId: receipt.keyId,
        suite: receipt.suite,
        signerKeyId: receipt.signerKeyId,
        signature: toBase64Url(receipt.signature),
        bindingSignature: toBase64Url(receipt.bindingSignature),
        scope: receipt.scope,
        creatorId: receipt.creatorId,
        members: receipt.members,
      },
    };
    const plaintext = utf8(
      JSON.stringify(
        skill ? { ...request, tool: undefined, input: undefined, operation: skill } : request,
      ),
    );
    if (plaintext.length > WORKER_SEALED_REQUEST_PLAINTEXT_BYTES) {
      return { ok: false, code: "WORKER_INPUT_TOO_LARGE" };
    }

    const requestId = await workerChatTaskRequestId(chat.id, toolCallId, stage);
    const sender = await openRequestSender(transport.encryptionPublicKey);
    try {
      const sealed = await sender.seal(
        pad(plaintext, "content"),
        buildAad(
          workerTaskAad({
            workspaceId: workspace.id,
            chatId: chat.id,
            requestId,
            field: "request",
          }),
        ),
      );
      const { taskId, replay } = await dispatchSealedTask(deps, {
        chatId: chat.id,
        userId,
        workerId,
        directory,
        tool: kind,
        toolCallId,
        stage,
        ...(executionTarget === "sandbox" ? { executionTarget } : {}),
        keyId: transport.keyId,
        encapsulated: sender.encapsulated,
        request: sealed,
        receiptEpoch: receipt.epoch,
        grantSignature: auth.kind === "grant" ? auth.signature : undefined,
      });
      if (replay) return ALREADY_EXECUTED;

      const outcome = await waitForSealedOutcome(
        deps,
        {
          chatId: chat.id,
          userId,
          taskId,
          ...(executionTarget === "sandbox" ? { executionTarget } : {}),
        },
        signal,
      );
      if (!outcome) return outcomeUnknown(taskId);
      if (!outcome.result) {
        return {
          ok: false,
          code: "WORKER_REQUEST_REFUSED",
          message: "The Worker did not run this request.",
        };
      }
      try {
        const opened = await openSym({
          key: sender.responseKey,
          envelope: outcome.result,
          aad: workerTaskAad({
            workspaceId: workspace.id,
            chatId: chat.id,
            requestId,
            field: "result",
          }),
        });
        const value: unknown = JSON.parse(new TextDecoder().decode(opened));
        if (skill) return workerSkillResultSchema.parse(value);
        const result = workerEditResultSchema.parse(value);
        if (kind === "read" && result.ok && result.instructions)
          scope.onInstructions?.(result.instructions);
        return toolOutput(result);
      } catch {
        return { ok: false, code: "INVALID_WORKER_OUTPUT" };
      }
    } finally {
      sender.responseKey.fill(0);
    }
  }

  function write(kind: "edit" | "create", input: string, callId: string, signal?: AbortSignal) {
    // The native session permits one pending preview. Serialize approved writes within this
    // model turn, including concurrent SDK tool execution.
    const result = writesQueue.then(async () => {
      if (signal?.aborted) return { ok: false, code: "REQUEST_ABORTED" };
      const preview = await executeSealed(kind, callId, "preview", input, signal);
      if (preview.ok !== true || typeof preview.previewId !== "string") return preview;
      // The Worker applies only the preview it staged for this signed call.
      return executeSealed(kind, callId, "apply", input, signal);
    });
    // A failed write must not leave the queue rejected and block later approved writes.
    writesQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  if (selected.includes("read")) {
    tools.worker_read = tool({
      description:
        executionTarget === "sandbox"
          ? "Read a text file relative to the selected Worker directory, which is mounted into this chat's Docker Sandbox on the Worker; reads are computed over the mounted directory. Returns hashline snapshots and the exact edit grammar. Read before editing; use nextLine to continue truncated reads."
          : "Read a text file relative to the selected Worker directory. Returns hashline snapshots and the exact edit grammar. Read before editing; use nextLine to continue truncated reads.",
      inputSchema: workerToolInputSchemas.read,
      execute: async (input, { toolCallId, abortSignal }) => {
        if (abortSignal?.aborted) return { ok: false, code: "REQUEST_ABORTED" };
        if (!usable) return unavailable();
        return executeSealed("read", toolCallId, "read", JSON.stringify(input), abortSignal);
      },
    });
  }
  if (selected.includes("edit")) {
    tools.worker_edit = tool({
      description:
        executionTarget === "sandbox"
          ? "Edit existing text files using a hashline patch built from worker_read's snapshots and grammar (or an apply_patch Update File envelope). File mutations are applied inside this chat's Docker Sandbox on the Worker over the mounted directory; edit previews are computed over the mounted directory without touching the host directory. Requires user approval before staging and applying. Cannot create, delete or move files. Only paths inside the selected Worker directory are allowed. Never automatically retry an unknown or partial write outcome."
          : "Edit existing text files using a hashline patch built from worker_read's snapshots and grammar (or an apply_patch Update File envelope). Requires user approval before staging and applying. Cannot create, delete or move files. Only paths inside the selected Worker directory are allowed. Never automatically retry an unknown or partial write outcome.",
      inputSchema: workerToolInputSchemas.edit,
      execute: (input, { toolCallId, abortSignal }) => {
        if (!usable) return unavailable();
        return write("edit", JSON.stringify(input), toolCallId, abortSignal);
      },
    });
    if (usable) toolApproval.worker_edit = "user-approval";
  }
  if (selected.includes("create")) {
    tools.worker_create = tool({
      description:
        executionTarget === "sandbox"
          ? "Create a new UTF-8 text file relative to the selected Worker directory, which is mounted into this chat's Docker Sandbox on the Worker; file mutations are applied inside the sandbox and edit previews are computed over the mounted directory without touching the host directory. Requires user approval before staging and applying. Refuses existing files; cannot modify existing files. Never automatically retry an unknown write outcome."
          : "Create a new UTF-8 text file relative to the selected Worker directory. Requires user approval before staging and applying. Refuses existing files; cannot modify existing files. Never automatically retry an unknown write outcome.",
      inputSchema: workerToolInputSchemas.create,
      execute: (input, { toolCallId, abortSignal }) => {
        if (!usable) return unavailable();
        return write("create", JSON.stringify(input), toolCallId, abortSignal);
      },
    });
    if (usable) toolApproval.worker_create = "user-approval";
  }
  if (selected.includes("bash")) {
    tools.worker_bash = tool({
      description:
        executionTarget === "sandbox"
          ? "Run a foreground shell command inside this chat's Docker Sandbox on the selected Worker, starting in its mounted configured directory. Requires user approval. Supports pipelines, redirection, builtins and installed executables. Bash is stateless between calls: shell variables and other shell state are not retained, and the working directory resets to the configured directory on every call. Returns bounded combined output, exit status and timeout metadata. No managed background jobs, PTY or services. Never automatically retry an unknown outcome."
          : "Run a foreground shell command on the selected Worker, starting in its configured directory. Requires user approval. Supports pipelines, redirection, builtins and installed executables. Runs with the Worker's OS permissions and environment; the directory is not a sandbox. Returns bounded combined output, exit status and timeout metadata. No managed background jobs, PTY or services. Never automatically retry an unknown outcome.",
      inputSchema: workerToolInputSchemas.bash,
      execute: async (input, { toolCallId, abortSignal }) => {
        if (abortSignal?.aborted) return { ok: false, code: "REQUEST_ABORTED" };
        if (!usable) return unavailable();
        return executeSealed("bash", toolCallId, "execute", JSON.stringify(input), abortSignal);
      },
    });
    if (usable) toolApproval.worker_bash = "user-approval";
  }

  const skills: WorkerChatTools["skills"] =
    selected.includes("read") && grant?.skillScopes?.length
      ? {
          async read(operation) {
            if (
              !grant.skillScopes?.includes(operation.scope) ||
              !workerId ||
              !(await lastSeen(deps.kv, [workerId])).has(workerId)
            )
              return;
            const signal = AbortSignal.timeout(WORKER_SKILL_TIMEOUT_MS[operation.tool]);
            const value = await executeSealed(
              "read",
              `skill-${crypto.randomUUID()}`,
              "read",
              "",
              signal,
              operation,
            );
            const parsed = workerSkillResultSchema.safeParse(value);
            if (parsed.success && parsed.data.ok && parsed.data.tool === operation.tool)
              return parsed.data;
          },
        }
      : undefined;
  const instructionKey =
    usable &&
    directory &&
    selected.includes("read") &&
    grant?.tools.includes("read") &&
    Date.now() - grant.issuedAt <= WORKER_GRANT_TTL_MS
      ? await scopedWorkerSecret(
          deps.authSecret,
          {
            userId,
            workspaceId: workspace.id,
            chatId: chat.id,
            workerId,
            directory,
            tools: ["read"],
            executionTarget,
          },
          "radium/v1/nested-instructions",
        )
      : undefined;
  if (Object.keys(toolApproval).length === 0 || directory === null)
    return { tools, toolApproval, skills, instructionKey };
  return {
    tools,
    skills,
    instructionKey,
    toolApproval,
    approvalSecret: await scopedWorkerSecret(deps.authSecret, {
      userId,
      workspaceId: workspace.id,
      chatId: chat.id,
      workerId,
      directory,
      tools: selected,
      executionTarget,
    }),
  };
}
