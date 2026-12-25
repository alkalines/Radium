import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  buildAad,
  ENCRYPTION_PUBLIC_KEY_BYTES,
  fromBase64Url,
  openRequestRecipient,
  sealBox,
  sealSym,
  toBase64Url,
  toolApprovalStatement,
  toolGrantStatement,
  unpad,
  utf8,
  type ChatScopeName,
} from "radium-crypto";
import { chatWorkerSessionId, type WorkerExecutionTarget } from "contracts/worker/chat-tools";
import { SandboxError } from "./sandbox/manager.js";
import { executeSkillSettings } from "./skills/settings";
import { withNestedInstructions, type GuestInstructions } from "./skills/instructions";
import { executeSkillRead, type GuestSkillReader } from "./skills/read";
import {
  parseWorkerToolInput,
  WORKER_APPROVAL_CLOCK_SKEW_MS,
  WORKER_APPROVAL_WINDOW_MS,
  WORKER_BASH_OUTPUT_BYTES,
  WORKER_EDIT_OUTPUT_BYTES,
  WORKER_GRANT_TTL_MS,
  WORKER_SEALED_RESULT_PLAINTEXT_BYTES,
  workerChatStageMatchesTool,
  workerChatTaskRequestId,
  workerReceiptAad,
  workerSealedTaskRequestSchema,
  workerSealedSkillReadSchema,
  WORKER_SKILL_TIMEOUT_MS,
  type WorkerSealedSkillRead,
  type WorkerSkillResult,
  type SkillReadOperation,
  workerTaskAad,
  skillSettingsAad,
  sealedSkillSettingsSchema,
  type WorkerBashRequest,
  type WorkerEditRequest,
  type WorkerEditResult,
  type WorkerSealedTaskRequest,
  type WorkerToolOperation,
} from "contracts/worker/tasks";
import { trpcErrorCode, type ServerClient } from "./client.js";
import { chatAudienceIncludes, verifyChatKey } from "./e2ee/chat-key.js";
import type { WorkerTrust } from "./e2ee/trust.js";
import type { WorkerApiOutputs } from "./protocol.js";

/** An assigned sealed task as `worker.tasks.assigned` serves it (bytes base64url). */
export type AssignedTask = WorkerApiOutputs["tasks"]["assigned"][number];
export type QueueTask = AssignedTask | WorkerApiOutputs["skillTasks"]["assigned"][number];

/** One completion of a claimed task (`worker.tasks.complete`); `result`/`receipt` base64url. */
export interface TaskCompletion {
  settings?: boolean;
  taskId: string;
  claimId: string;
  /** The revision the claim returned; a newer one makes the server answer `CONFLICT`. */
  expectedRevision: number;
  ok: boolean;
  result?: string;
  receipt?: string;
}

/** The task procedures the consumer calls; a seam for tests. */
export interface TaskTransport {
  /** Up to four oldest tasks of this Worker still waiting to be claimed (`sent`). */
  assigned(): Promise<QueueTask[]>;
  /** Claim a task for this process; `null` when it is no longer claimable. */
  claim(input: {
    taskId: string;
    claimId: string;
    settings?: boolean;
  }): Promise<{ revision: number } | null>;
  /** Rejects with tRPC `CONFLICT` for a stale revision and `FORBIDDEN` for a refused completion. */
  complete(input: TaskCompletion): Promise<{ status: "completed" | "acknowledged" | "discarded" }>;
}

/** {@link TaskTransport} over the control client (`worker.tasks.*`). */
export function serverTaskTransport(client: ServerClient): TaskTransport {
  return {
    async assigned() {
      const [chat, settings] = await Promise.all([
        client.worker.tasks.assigned.query({ status: "sent" }),
        client.worker.skillTasks.assigned.query().catch(() => []),
      ]);
      return [...chat, ...settings];
    },
    claim: ({ settings, ...input }) =>
      settings
        ? client.worker.skillTasks.claim.mutate(input)
        : client.worker.tasks.claim.mutate(input),
    complete: ({ settings, ...input }) =>
      settings
        ? client.worker.skillTasks.complete.mutate({
            taskId: input.taskId,
            claimId: input.claimId,
            ok: input.ok,
            result: input.result,
          })
        : client.worker.tasks.complete.mutate(input),
  };
}

/** Executes Worker filesystem edit requests on the local machine. */
export interface EditExecutor {
  /** Execute one claimed edit and return its result text for receipt handling. */
  execute(request: WorkerEditRequest): Promise<string>;

  /** Release any local resources owned by the executor. */
  close(): Promise<void>;
}

/** Executes Worker Bash requests on the local machine. */
export interface BashExecutor {
  /** Execute one claimed Bash request and return its serialized result. */
  execute(request: WorkerBashRequest): Promise<string>;

  /** Abort active commands and release local shell resources. */
  close(): Promise<void>;
}

/** Sandbox-target edit executor: a host-target task for a session drops its sandbox. */
export interface SandboxEditExecutorLike extends EditExecutor {
  readSkill?: GuestSkillReader;
  readInstructions?: GuestInstructions;
  hostTarget?(sessionId: string): Promise<void>;
}

/** Sandbox-target Bash executor: a host-target task for a session drops its sandbox. */
export interface SandboxBashExecutorLike extends BashExecutor {
  hostTarget?(sessionId: string): Promise<void>;
}

/** Sandbox executors selected per sealed task by its signed execution target. */
export interface SandboxTaskSelection {
  edit?: SandboxEditExecutorLike;
  bash?: SandboxBashExecutorLike;
}

/** What the task consumer needs from a paired Worker's trust anchor (`WorkerTrust`). */
export type TaskTrust = Pick<
  WorkerTrust,
  | "workspaceId"
  | "workerId"
  | "encryptionSeed"
  | "verifyUser"
  | "highWater"
  | "advanceHighWater"
  | "pin"
  | "claimOnce"
>;

/** Lifecycle of the task consumer, driven by the control connection and downlink notices. */
export interface TaskConsumer {
  /** Re-read the assigned tasks (a `tasks` notice or a downlink `sync`). */
  refresh(): void;

  /** Claim and run tasks only while the control connection is authorized. */
  setAvailable(value: boolean): void;

  /** Stop claiming, finish local work, flush receipts (bounded) and close the executors. */
  close(): Promise<void>;
}

/**
 * A completion waiting for delivery; the sealed bytes are produced once and retried as they are.
 * `revision` is the claim's, so a completion can never overwrite a newer revision.
 */
type Receipt = {
  task: QueueTask;
  revision: number;
  ok: boolean;
  result?: string;
  receipt?: string;
};

/** A preview this process staged for one signed Edit/Create call; only it can be applied. */
type StagedPreview = {
  previewId: string;
  sessionId: string;
  directory: string;
  input: string;
  executionTarget: WorkerExecutionTarget;
};

/** Receipt deliveries are retried this often while any is pending. */
const RECEIPT_RETRY_MS = 5_000;
/** Assigned tasks are re-read this often besides notices, which are best effort. */
const ASSIGNED_POLL_MS = 30_000;

/**
 * Consume this Worker's sealed edit and Bash tasks. Assigned tasks are re-read on `refresh()`
 * (downlink notices), on every {@link ASSIGNED_POLL_MS} and after a page was worked through.
 *
 * The consumer claims each task before local execution and runs it only under the workspace
 * owner's signature (see {@link runSealedTask}). If receipt delivery fails, it retains and retries
 * the result without executing the task again. Shutdown closes the Bash executor first, waits for
 * local work, attempts a bounded receipt flush, and then closes the edit executor. A process crash
 * can leave an operation's outcome unknown; receipts are in memory and are not replayed after
 * restart.
 */
export function consumeEditTasks(
  transport: TaskTransport,
  executor: EditExecutor,
  bashExecutor: BashExecutor | undefined,
  trust: TaskTrust,
  sandbox?: SandboxTaskSelection,
): TaskConsumer {
  const claimId = crypto.randomUUID();
  let available = false;
  let stopped = false;
  let running: Promise<void> | undefined;
  let changed = false;
  const { promise: cancelled, resolve: cancel } = Promise.withResolvers<undefined>();
  const receipts = new Map<string, Receipt>();
  const previews = new Map<string, StagedPreview>();
  const network = <T>(promise: Promise<T>) => Promise.race([promise, cancelled]);

  /** Deliver one receipt; true when nothing is left to deliver for its task. */
  async function completeReceipt(receipt: Receipt): Promise<boolean> {
    try {
      // Completed, acknowledged (an identical repeat) and discarded (pruned) all end the task here.
      await transport.complete({
        ...("settings" in receipt.task ? { settings: true } : {}),
        taskId: receipt.task.id,
        claimId,
        expectedRevision: receipt.revision,
        ok: receipt.ok,
        result: receipt.result,
        receipt: receipt.receipt,
      });
      return true;
    } catch (error) {
      // Another revision won (CONFLICT) or the server refuses this completion for good (FORBIDDEN):
      // retrying the same bytes cannot change that.
      const code = trpcErrorCode(error);
      if (code === "CONFLICT" || code === "FORBIDDEN") return true;
      throw error;
    }
  }

  async function pump() {
    if (running || stopped || !available) return;
    changed = false;
    running = (async () => {
      for (const receipt of receipts.values()) {
        if (stopped || !available) return;
        try {
          const delivered = await network(completeReceipt(receipt));
          if (delivered) receipts.delete(receipt.task.id);
        } catch {
          // Retain the receipt for reconnection; never call execute again.
          return;
        }
      }
      // Do not accumulate execution results during an output transport outage.
      if (receipts.size) return;

      let page: QueueTask[] | undefined;
      try {
        page = await network(transport.assigned());
      } catch {
        return;
      }
      let claimedAny = false;
      for (const task of page ?? []) {
        if (stopped || !available) return;
        let claim: { revision: number } | null | undefined;
        try {
          claim = await network(
            transport.claim({
              taskId: task.id,
              claimId,
              ...("settings" in task ? { settings: true } : {}),
            }),
          );
        } catch {
          return;
        }
        if (!claim) continue;
        claimedAny = true;
        if (stopped || !available) {
          receipts.set(task.id, notExecuted(task, claim.revision));
          return;
        }
        const receipt = await runSealedTask(task, claim.revision, trust, {
          executor,
          bashExecutor,
          previews,
          sandbox,
        });
        receipts.set(task.id, receipt);
        if (stopped || !available) return;
        try {
          const delivered = await network(completeReceipt(receipt));
          if (delivered) receipts.delete(task.id);
          else return;
        } catch {
          return;
        }
      }
      // A page holds only the oldest few tasks; read again once this one was worked through.
      if (claimedAny) changed = true;
    })().finally(() => {
      running = undefined;
      if (changed) {
        changed = false;
        void pump();
      }
    });
    await running;
  }

  const refresh = () => {
    changed = true;
    void pump();
  };
  const retry = setInterval(() => {
    if (receipts.size) void pump();
  }, RECEIPT_RETRY_MS);
  const poll = setInterval(refresh, ASSIGNED_POLL_MS);

  return {
    refresh,
    setAvailable(value: boolean) {
      available = value;
      changed = true;
      if (value) void pump();
    },
    async close() {
      if (stopped) return;
      stopped = true;
      cancel(undefined);
      clearInterval(retry);
      clearInterval(poll);
      await bashExecutor?.close();
      await sandbox?.bash?.close();
      await running;
      // Finish an already-running local edit before closing the transport. This is
      // a bounded best-effort flush; a crash/partition still has an unknown outcome.
      for (const receipt of receipts.values()) {
        let timer: Timer | undefined;
        try {
          const timeout = Promise.withResolvers<undefined>();
          timer = setTimeout(() => timeout.resolve(undefined), 2_000);
          const delivered = await Promise.race([completeReceipt(receipt), timeout.promise]);
          if (delivered) receipts.delete(receipt.task.id);
        } catch {
          // No replay on a later process; the processing task must be inspected.
        } finally {
          clearTimeout(timer);
        }
      }
      previews.clear();
      await sandbox?.edit?.close();
      await executor.close();
    },
  };
}

/**
 * A claimed task that was not run (transport lost or shutdown between claim and execution). Its
 * result would have to be sealed under the request key; without opening the request there is none.
 */
function notExecuted(task: QueueTask, revision: number): Receipt {
  return { task, revision, ok: false };
}

/** Fixed refusal codes; none carries request content. */
type Refusal =
  | "REQUEST_INVALID"
  | "REQUEST_MISMATCH"
  | "AUTHORIZATION_MISSING"
  | "SIGNATURE_INVALID"
  | "SIGNER_NOT_OWNER"
  | "GRANT_SUPERSEDED"
  | "GRANT_MISSING_TOOL"
  | "GRANT_EXPIRED"
  | "APPROVAL_EXPIRED"
  | "INPUT_INVALID"
  | "PREVIEW_UNKNOWN"
  | "ALREADY_EXECUTED"
  | "RECEIPT_KEY_INVALID"
  | "SANDBOX_TARGET_MISMATCH"
  | "TRUST_UNAVAILABLE";

const REFUSAL_MESSAGES: Record<Refusal, string> = {
  REQUEST_INVALID: "The Worker refused a malformed request.",
  REQUEST_MISMATCH: "The request does not match its task.",
  AUTHORIZATION_MISSING: "This call needs the workspace owner's approval signature.",
  SIGNATURE_INVALID: "The approval signature does not match this call.",
  SIGNER_NOT_OWNER: "Only the workspace owner can authorize Worker tools.",
  GRANT_SUPERSEDED:
    "This chat's Worker authorization was replaced. Open this chat unlocked to authorize the Worker.",
  GRANT_MISSING_TOOL: "Open this chat unlocked to authorize the Worker.",
  GRANT_EXPIRED:
    "This chat's Worker authorization expired (or is dated in the future). Open this chat unlocked and approve the Worker selection again.",
  APPROVAL_EXPIRED: "This approval is too old (or from a clock far ahead); approve the call again.",
  INPUT_INVALID: "The approved input is not a valid tool call.",
  PREVIEW_UNKNOWN: "This Worker did not stage a preview for this approved call.",
  ALREADY_EXECUTED: "This approved call already ran on the Worker.",
  RECEIPT_KEY_INVALID: "The chat key for this call is not bound to this chat.",
  SANDBOX_TARGET_MISMATCH:
    "This call was approved for a different execution target. Approve it again for the selected target.",
  TRUST_UNAVAILABLE: "The Worker cannot verify the workspace roster.",
};

class TaskRefusal extends Error {
  constructor(readonly code: Refusal) {
    super(REFUSAL_MESSAGES[code]);
  }
}

/** Persistent mark of the newest standing grant (`issuedAt`) this Worker accepted for a chat. */
function grantMark(chatId: string): string {
  return `tool-grant:${chatId}`;
}

/**
 * Check that the owner authorized exactly this request and derive the operation from signed data.
 * Edit/Create/Bash need a per-call approval over the input; Read needs the chat's standing grant,
 * at most {@link WORKER_GRANT_TTL_MS} old and not older than the newest grant this Worker has seen
 * for the chat. Directory, chat, Worker, tool, call ID and the receipt recipient come from the
 * signed statement, never from unsigned task fields.
 */
async function authorize(
  request: SealedRequest,
  trust: TaskTrust,
): Promise<{
  operation: WorkerToolOperation | SkillReadOperation;
  input: string;
  signerUserId: string;
  executionTarget: WorkerExecutionTarget;
  approvedAt?: number;
}> {
  const { authorization } = request;
  // The statement is rebuilt from the request's receipt: a dropped, swapped or redirected receipt
  // no longer matches what the owner signed.
  const recipient = request.receipt
    ? {
        chatE2eeId: request.receipt.e2eeId,
        scope: request.receipt.scope,
        creatorId: request.receipt.creatorId,
      }
    : null;
  const now = Date.now();
  // The sealed request's execution target is part of the signed statement (appended only for
  // sandbox, so host approvals/grants keep verifying byte-for-byte).
  const executionTarget: WorkerExecutionTarget = request.executionTarget ?? "host";
  let message: Uint8Array;
  let input: string;
  if (request.tool === "read") {
    if (authorization.kind !== "grant" || request.input === undefined) {
      throw new TaskRefusal("GRANT_MISSING_TOOL");
    }
    if (!authorization.tools.includes("read")) throw new TaskRefusal("GRANT_MISSING_TOOL");
    // Bound the issue time before any high-water read or write: a far-future grant must not
    // supersede every later one.
    if (
      authorization.issuedAt > now + WORKER_APPROVAL_CLOCK_SKEW_MS ||
      now - authorization.issuedAt > WORKER_GRANT_TTL_MS
    ) {
      throw new TaskRefusal("GRANT_EXPIRED");
    }
    if (authorization.issuedAt < trust.highWater(grantMark(request.chatId))) {
      throw new TaskRefusal("GRANT_SUPERSEDED");
    }
    message = toolGrantStatement({
      workspaceId: request.workspaceId,
      chatId: request.chatId,
      workerId: request.workerId,
      directory: request.directory,
      tools: authorization.tools,
      skillScopes: authorization.skillScopes,
      issuedAt: authorization.issuedAt,
      executionTarget,
      receipt: recipient,
    });
    input = request.input;
  } else {
    if (authorization.kind !== "approval") throw new TaskRefusal("AUTHORIZATION_MISSING");
    message = toolApprovalStatement({
      workspaceId: request.workspaceId,
      chatId: request.chatId,
      workerId: request.workerId,
      directory: request.directory,
      tool: request.tool,
      toolCallId: request.toolCallId,
      input: utf8(authorization.input),
      approvedAt: authorization.approvedAt,
      executionTarget,
      receipt: recipient && request.receipt ? { ...recipient, keyId: request.receipt.keyId } : null,
    });
    input = authorization.input;
  }

  let signature: Uint8Array;
  try {
    signature = fromBase64Url(authorization.signature);
  } catch {
    throw new TaskRefusal("SIGNATURE_INVALID");
  }
  const signer = await trust
    .verifyUser({ signerKeyId: authorization.signerKeyId, message, signature })
    .catch(() => {
      throw new TaskRefusal("TRUST_UNAVAILABLE");
    });
  if (!signer) {
    // A signature valid for the opposite target is a target mismatch, not a forgery: the owner
    // approved this call for the other backend and this request must not run under either.
    const other: WorkerExecutionTarget = executionTarget === "sandbox" ? "host" : "sandbox";
    const otherMessage =
      authorization.kind === "grant"
        ? toolGrantStatement({
            workspaceId: request.workspaceId,
            chatId: request.chatId,
            workerId: request.workerId,
            directory: request.directory,
            tools: authorization.tools,
            skillScopes: authorization.skillScopes,
            issuedAt: authorization.issuedAt,
            executionTarget: other,
            receipt: recipient,
          })
        : toolApprovalStatement({
            workspaceId: request.workspaceId,
            chatId: request.chatId,
            workerId: request.workerId,
            directory: request.directory,
            tool: request.tool,
            toolCallId: request.toolCallId,
            input: utf8(authorization.input),
            approvedAt: authorization.approvedAt,
            executionTarget: other,
            receipt:
              recipient && request.receipt ? { ...recipient, keyId: request.receipt.keyId } : null,
          });
    const otherSigner = await trust
      .verifyUser({ signerKeyId: authorization.signerKeyId, message: otherMessage, signature })
      .catch(() => null);
    if (otherSigner?.role === "owner") throw new TaskRefusal("SANDBOX_TARGET_MISMATCH");
    throw new TaskRefusal("SIGNATURE_INVALID");
  }
  // Only owners get Worker tools; a member's valid signature authorizes nothing here.
  if (signer.role !== "owner") throw new TaskRefusal("SIGNER_NOT_OWNER");

  const operation =
    "operation" in request ? request.operation : parseWorkerToolInput(request.tool, input);
  if (!operation) throw new TaskRefusal("INPUT_INVALID");

  if (authorization.kind === "grant") {
    // Equal timestamps must not let different owner-signed grants equivocate.
    const grantDigest = createHash("sha256").update(message).digest("hex");
    if (!(await trust.pin(`${grantMark(request.chatId)}:${authorization.issuedAt}`, grantDigest))) {
      throw new TaskRefusal("GRANT_SUPERSEDED");
    }
    await trust.advanceHighWater(grantMark(request.chatId), authorization.issuedAt);
    if (authorization.issuedAt < trust.highWater(grantMark(request.chatId))) {
      throw new TaskRefusal("GRANT_SUPERSEDED");
    }
    return { operation, input, signerUserId: signer.userId, executionTarget };
  }
  // The window bounds how long executed approvals must be remembered to refuse replays.
  if (
    authorization.approvedAt > now + WORKER_APPROVAL_CLOCK_SKEW_MS ||
    now - authorization.approvedAt > WORKER_APPROVAL_WINDOW_MS
  ) {
    throw new TaskRefusal("APPROVAL_EXPIRED");
  }
  return {
    operation,
    input,
    signerUserId: signer.userId,
    executionTarget,
    approvedAt: authorization.approvedAt,
  };
}

type SealedRequest =
  | WorkerSealedTaskRequest
  | (WorkerSealedSkillRead & { tool: "read"; input: string });

function parseSealedRequest(value: unknown): SealedRequest | undefined {
  if (typeof value === "object" && value !== null && "operation" in value) {
    const parsed = workerSealedSkillReadSchema.safeParse(value);
    if (parsed.success)
      return { ...parsed.data, tool: "read", input: JSON.stringify(parsed.data.operation) };
    return;
  }
  return workerSealedTaskRequestSchema.safeParse(value).data;
}

/**
 * Open, authorize and run one sealed built-in tool task, then seal the outcome: the result under the
 * request's response key (`workerTaskAad` field `result`) for the dispatching action, and, when the
 * request names a chat key epoch, a durable receipt to that chat key. A request that cannot be
 * opened gets no result. Every refusal is a fixed code; nothing about the request is logged.
 */
async function runSealedTask(
  task: QueueTask,
  revision: number,
  trust: TaskTrust,
  local: {
    executor: EditExecutor;
    bashExecutor?: BashExecutor;
    previews: Map<string, StagedPreview>;
    sandbox?: SandboxTaskSelection;
  },
): Promise<Receipt> {
  const failed: Receipt = { task, revision, ok: false };
  if (task.workspaceId !== trust.workspaceId) return failed;

  // The AAD binds the request to this workspace, chat and request ID, so a relocated request fails.
  const aad = (field: "request" | "result") =>
    "settings" in task
      ? skillSettingsAad({ ...task, workerId: trust.workerId, field })
      : workerTaskAad({ ...task, field });
  const seed = trust.encryptionSeed();
  let encapsulated: Uint8Array;
  let responseKey: Uint8Array | undefined;
  let plaintext: Uint8Array;
  try {
    encapsulated = fromBase64Url(task.encapsulated);
    const recipient = await openRequestRecipient(seed, encapsulated);
    responseKey = recipient.responseKey;
    plaintext = unpad(await recipient.open(fromBase64Url(task.request), buildAad(aad("request"))));
  } catch {
    responseKey?.fill(0);
    return failed;
  } finally {
    seed.fill(0);
  }

  try {
    // A request that does not parse or does not describe this task gets no result at all.
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder().decode(plaintext));
    } catch {
      return failed;
    }
    const keyRef = createHash("sha256").update(encapsulated).digest().subarray(0, 16);
    if ("settings" in task) {
      const settings = sealedSkillSettingsSchema.parse(parsedJson);
      if (settings.requestId !== task.requestId) return failed;
      const outcome = await executeSkillSettings(settings, trust);
      const json = utf8(JSON.stringify(outcome));
      if (json.length > WORKER_SEALED_RESULT_PLAINTEXT_BYTES) return failed;
      const sealed = await sealSym({
        key: responseKey,
        keyRef: new Uint8Array(keyRef),
        plaintext: json,
        aad: aad("result"),
      });
      return { task, revision, ok: !("ok" in outcome) || outcome.ok, result: toBase64Url(sealed) };
    }
    const request = parseSealedRequest(parsedJson);
    if (!request) return failed;
    // The recipient of the durable receipt is authenticated before anything runs.
    const receiptKey = request.receipt
      ? await verifyReceipt(request.receipt, request.chatId, trust)
      : undefined;
    if (
      request.workspaceId !== trust.workspaceId ||
      request.workerId !== trust.workerId ||
      request.chatId !== task.chatId ||
      request.toolCallId !== task.toolCallId ||
      !workerChatStageMatchesTool(request.tool, request.stage) ||
      // `requestId` names the call stage; the server's dispatch derived it the same way.
      task.requestId !==
        (await workerChatTaskRequestId(request.chatId, request.toolCallId, request.stage)) ||
      !isAbsolute(request.directory) ||
      request.directory.includes("\0") ||
      receiptKey === null
    ) {
      return failed;
    }

    let result: WorkerEditResult | WorkerSkillResult;
    try {
      result = await execute(request, trust, local, receiptKey ?? undefined);
    } catch (error) {
      if (!(error instanceof TaskRefusal)) throw error;
      // An unauthorized recipient gets no receipt, and the dispatching action no result.
      if (error.code === "RECEIPT_KEY_INVALID") return failed;
      result = {
        ok: false,
        code: error.code,
        output: JSON.stringify({ ok: false, code: error.code, message: error.message }),
      };
    }

    let resultJson = utf8(JSON.stringify(result));
    if (resultJson.length > WORKER_SEALED_RESULT_PLAINTEXT_BYTES) {
      result = { ok: false, code: "OUTPUT_TOO_LARGE" };
      resultJson = utf8(JSON.stringify(result));
    }
    const sealedResult = await sealSym({
      key: responseKey,
      keyRef: new Uint8Array(keyRef),
      plaintext: resultJson,
      aad: aad("result"),
    });

    let receipt: Uint8Array | undefined;
    if (request.receipt && receiptKey) {
      receipt = await sealBox({
        recipientPublicKey: receiptKey.publicKey,
        plaintext: resultJson,
        aad: workerReceiptAad({
          workspaceId: request.workspaceId,
          chatE2eeId: request.receipt.e2eeId,
          toolCallId: request.toolCallId,
          stage: request.stage,
        }),
        pad: "content",
      });
    }
    return {
      task,
      revision,
      ok: result.ok,
      result: toBase64Url(sealedResult),
      receipt: receipt && toBase64Url(receipt),
    };
  } catch {
    return failed;
  } finally {
    responseKey!.fill(0);
  }
}

/** Bound the wait independently of sandbox startup or a stalled filesystem. */
async function runSkillRead(
  operation: SkillReadOperation,
  sessionId: string,
  directory: string,
  executionTarget: WorkerExecutionTarget,
  guest?: SandboxEditExecutorLike,
): Promise<WorkerSkillResult> {
  const timeout = Promise.withResolvers<WorkerSkillResult>();
  const timer = setTimeout(
    () => timeout.resolve({ ok: false, code: "SKILL_TIMEOUT" }),
    WORKER_SKILL_TIMEOUT_MS[operation.tool],
  );
  try {
    return await Promise.race([
      timeout.promise,
      executeSkillRead(operation, {
        sessionId,
        directory,
        sandbox: executionTarget === "sandbox",
        guest: guest?.readSkill?.bind(guest),
      }),
    ]);
  } catch {
    return { ok: false, code: "SKILL_UNAVAILABLE" };
  } finally {
    clearTimeout(timer);
  }
}

/** Run an authorized request once; persistent marks refuse a replay of the same call stage. */
async function execute(
  request: SealedRequest,
  trust: TaskTrust,
  local: {
    executor: EditExecutor;
    bashExecutor?: BashExecutor;
    previews: Map<string, StagedPreview>;
    sandbox?: SandboxTaskSelection;
  },
  receipt?: VerifiedReceipt,
): Promise<WorkerEditResult | WorkerSkillResult> {
  const { operation, input, signerUserId, executionTarget, approvedAt } = await authorize(
    request,
    trust,
  );
  if (receipt) {
    // The approving owner must belong to the chat's audience and nothing older than an epoch
    // already seen may receive new content; the creator is pinned for the chat's lifetime.
    const mark = `chat-receipt-epoch:${request.chatId}`;
    if (
      !chatAudienceIncludes(receipt, signerUserId) ||
      !(await trust.pin(`chat-creator:${request.chatId}`, receipt.creatorId)) ||
      receipt.epoch < trust.highWater(mark)
    )
      throw new TaskRefusal("RECEIPT_KEY_INVALID");
    await trust.advanceHighWater(mark, receipt.epoch);
    if (receipt.epoch < trust.highWater(mark)) throw new TaskRefusal("RECEIPT_KEY_INVALID");
  }
  if (approvedAt !== undefined) {
    // Claimed before execution: an interrupted run has an unknown outcome and never reruns. The
    // claim outlives the approval window, after which the approval itself is refused.
    const digest = createHash("sha256")
      .update(
        JSON.stringify([request.workspaceId, request.chatId, request.toolCallId, request.stage]),
      )
      .digest("hex");
    const expiresAt = approvedAt + WORKER_APPROVAL_WINDOW_MS + WORKER_APPROVAL_CLOCK_SKEW_MS;
    if (!(await trust.claimOnce(`tool-call:${digest}`, expiresAt))) {
      throw new TaskRefusal("ALREADY_EXECUTED");
    }
  }

  // Local native snapshots cannot cross a workspace, signer, or chat boundary.
  const sessionId = createHash("sha256")
    .update(
      JSON.stringify([
        request.workspaceId,
        signerUserId,
        request.chatId,
        await chatWorkerSessionId(request.chatId, request.directory),
      ]),
    )
    .digest("hex");
  const directory = request.directory;
  const previewKey = `${request.chatId}:${request.toolCallId}`;

  try {
    // Executor selection by signed target: sandbox previews/apply and Bash run in the guest,
    // reads stay with the host computation, and a sandbox-required call with no sandbox
    // executor fails fixed — never a silent host fallback.
    if (executionTarget === "host") {
      await local.sandbox?.edit?.hostTarget?.(sessionId).catch(() => undefined);
      await local.sandbox?.bash?.hostTarget?.(sessionId).catch(() => undefined);
    }
    const editExecutor = executionTarget === "sandbox" ? local.sandbox?.edit : local.executor;
    switch (operation.tool) {
      case "discover_skills":
      case "read_skill_resource":
        return runSkillRead(operation, sessionId, directory, executionTarget, local.sandbox?.edit);
      case "read": {
        const { path, startLine, maxLines } = operation;
        const output = await local.executor.execute({
          sessionId,
          directory,
          action: { kind: "read", path, startLine, maxLines },
        });
        const guest = local.sandbox?.edit;
        return withNestedInstructions(executionResult(output, "edit"), {
          sessionId,
          directory,
          path,
          sandbox: executionTarget === "sandbox",
          guest: guest?.readInstructions?.bind(guest),
        });
      }
      case "edit":
      case "create": {
        if (!editExecutor) return { ok: false, code: "SANDBOX_UNAVAILABLE" };
        if (request.stage === "preview") {
          const output = await editExecutor.execute({
            sessionId,
            directory,
            writeMode: operation.tool,
            action: { kind: "preview", patch: operation.patch },
          });
          const result = executionResult(output, "edit");
          const previewId = result.ok ? stagedPreviewId(result.output) : null;
          if (previewId) {
            // Native sessions expire previews anyway; keep this index as small as their limit.
            if (local.previews.size >= 64) {
              local.previews.delete(local.previews.keys().next().value!);
            }
            local.previews.set(previewKey, {
              previewId,
              sessionId,
              directory,
              input,
              executionTarget,
            });
          }
          return result;
        }
        // Apply only the preview this process staged for the same signed call and input,
        // under the same execution target it was previewed with.
        const staged = local.previews.get(previewKey);
        local.previews.delete(previewKey);
        if (
          staged &&
          (staged.input !== input ||
            staged.sessionId !== sessionId ||
            staged.directory !== directory ||
            staged.executionTarget !== executionTarget)
        ) {
          if (staged.executionTarget !== executionTarget) {
            throw new TaskRefusal("SANDBOX_TARGET_MISMATCH");
          }
          throw new TaskRefusal("PREVIEW_UNKNOWN");
        }
        if (!staged) throw new TaskRefusal("PREVIEW_UNKNOWN");
        const output = await editExecutor.execute({
          sessionId,
          directory,
          writeMode: operation.tool,
          action: { kind: "apply", previewId: staged.previewId },
        });
        return executionResult(output, "edit");
      }
      case "bash": {
        const bashExecutor =
          executionTarget === "sandbox" ? local.sandbox?.bash : local.bashExecutor;
        if (!bashExecutor) {
          return executionTarget === "sandbox"
            ? { ok: false, code: "SANDBOX_UNAVAILABLE" }
            : { ok: false, code: "BASH_UNAVAILABLE" };
        }
        const output = await bashExecutor.execute({
          directory,
          sessionId,
          command: operation.command,
          timeoutSeconds: operation.timeoutSeconds,
        });
        return executionResult(output, "bash");
      }
    }
  } catch (error) {
    if (error instanceof TaskRefusal) throw error;
    if (error instanceof SandboxError) return { ok: false, code: error.code };
    return {
      ok: false,
      code: request.tool === "bash" ? "BASH_EXECUTION_FAILED" : "EDIT_EXECUTION_FAILED",
    };
  }
}

function stagedPreviewId(output: string): string | null {
  try {
    const value: unknown = JSON.parse(output);
    if (
      typeof value === "object" &&
      value !== null &&
      "ok" in value &&
      value.ok === true &&
      "previewId" in value &&
      typeof value.previewId === "string" &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(value.previewId)
    ) {
      return value.previewId;
    }
  } catch {
    /* Not a preview result. */
  }
  return null;
}

/** The receipt's chat public key, or `null` when it is not a well-formed encryption public key. */
function decodeReceiptKey(text: string): Uint8Array | null {
  try {
    const key = fromBase64Url(text);
    return key.length === ENCRYPTION_PUBLIC_KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

/** A receipt recipient whose epoch signature, binding signature and signer authority verified. */
type VerifiedReceipt = {
  publicKey: Uint8Array;
  scope: ChatScopeName;
  creatorId: string;
  members: string[];
  epoch: number;
};

/**
 * Authenticate the chat key a request names for its durable receipt. The request is only as
 * trustworthy as the server that assembled it, so the key must carry the roster-verified epoch
 * signature and a binding signature over this exact chat; any substituted key (another chat's,
 * another scope's, an unbound epoch) yields `null` and the task is not run.
 */
async function verifyReceipt(
  receipt: NonNullable<WorkerSealedTaskRequest["receipt"]>,
  chatId: string,
  trust: TaskTrust,
): Promise<VerifiedReceipt | null> {
  const publicKey = decodeReceiptKey(receipt.publicKey);
  if (!publicKey) return null;
  try {
    const signer = await verifyChatKey(trust, {
      chatId,
      e2eeId: receipt.e2eeId,
      epoch: receipt.epoch,
      keyId: receipt.keyId,
      suite: receipt.suite,
      publicKey,
      signerKeyId: receipt.signerKeyId,
      signature: fromBase64Url(receipt.signature),
      bindingSignature: fromBase64Url(receipt.bindingSignature),
      scope: receipt.scope,
      creatorId: receipt.creatorId,
      members: receipt.members,
    });
    if (!signer) return null;
  } catch {
    return null;
  }
  return {
    publicKey,
    scope: receipt.scope,
    creatorId: receipt.creatorId,
    members: receipt.members,
    epoch: receipt.epoch,
  };
}

function executionResult(output: string, operation: string): WorkerEditResult {
  const bash = operation === "bash";
  if (
    new TextEncoder().encode(output).length >
    (bash ? WORKER_BASH_OUTPUT_BYTES : WORKER_EDIT_OUTPUT_BYTES)
  )
    return { ok: false, code: bash ? "BASH_OUTPUT_TOO_LARGE" : "EDIT_OUTPUT_TOO_LARGE" };
  try {
    const response: unknown = JSON.parse(output);
    if (response && typeof response === "object" && "ok" in response && response.ok === false) {
      const fallbackCode = bash ? "BASH_EXECUTION_FAILED" : "EDIT_EXECUTION_FAILED";
      const code =
        "code" in response &&
        typeof response.code === "string" &&
        /^[A-Z0-9_]{1,80}$/.test(response.code)
          ? response.code
          : fallbackCode;
      return { ok: false, code, output };
    }
  } catch {
    /* Non-JSON executor output is still a bounded tool result. */
  }
  return { ok: true, output };
}
