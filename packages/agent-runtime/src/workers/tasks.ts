import { TRPCError } from "@trpc/server";
import { validChatWorkerDirectory, type WorkerExecutionTarget } from "contracts/worker/chat-tools";
import {
  WORKER_SEALED_RESULT_BYTES,
  WORKER_TASK_ENCAPSULATED_BYTES,
  WORKER_TASK_RETENTION_MS,
  WORKER_SEALED_REQUEST_BYTES,
  type WorkerChatStage,
  type WorkerChatTool,
  workerChatStageMatchesTool,
  workerChatTaskRequestId,
} from "contracts/worker/tasks";
import { boxField } from "contracts/e2ee/keys";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { equalBytes, toBase64Url } from "radium-crypto";
import { z } from "zod";

import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import type { ChatRow } from "platform/db/schema/chats";
import { workerChatCalls, workerTasks, workerSkillTasks } from "../db/schema/workers";
import { authorizeChat, type ChatWorkspace } from "chatroom/chats/access";
import { lockChat } from "chatroom/chats/keys";
import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { notifyWorkers } from "./downlink";
import { certifiedWorkerKeys } from "./keys";
import { workerProcedure } from "./procedures";

/*
 * Sealed Worker tasks for the Chatroom's built-in tools (docs/deprecated/E2EE/Data.md "Worker Tasks From The
 * Built-In Tools"). The chat turn seals each stage to the Worker's certified key and dispatches it
 * here; the Worker claims, runs and completes it. The server checks only metadata it can see
 * (owner, chat, selected Worker/directory/tool, stage shape, byte bounds, current certified key)
 * and relays bytes. Every state change is a compare-and-set on `revision` and `claim_id`, so a
 * stage runs at most once per dispatch and a completion is accepted once.
 */

/** Bus channel woken when a task reaches a terminal state, for the turn waiting on it. */
export function taskChannel(taskId: string) {
  return `worker-task:${taskId}`;
}

function taskDenied(): never {
  throw new TRPCError({ code: "FORBIDDEN", message: "Worker task denied." });
}

/** One sealed stage the chat turn dispatches. */
export type SealedDispatch = {
  /** Recheck a standing grant under the chat lock, including during resumed turns. */
  grantSignature?: string;
  chatId: string;
  userId: string;
  workerId: string;
  directory: string;
  tool: WorkerChatTool;
  toolCallId: string;
  stage: WorkerChatStage;
  /** The chat's stored execution target at dispatch; absent means host. */
  executionTarget?: WorkerExecutionTarget;
  keyId: string;
  encapsulated: Uint8Array;
  request: Uint8Array;
  /** The chat key epoch the Worker seals the durable receipt to. */
  receiptEpoch: number;
};

/**
 * The chat and workspace of a dispatch after re-checking, under the chat row lock: the user still
 * reads the chat and owns its live workspace, the chat's stored selection names this Worker,
 * directory and tool, and the Worker is active. Owner-only because Worker configuration is.
 */
async function authorizeDispatch(
  tx: Database,
  input: SealedDispatch,
): Promise<{ chat: ChatRow; workspace: ChatWorkspace }> {
  const access = await authorizeChat(tx, input.chatId, input.userId);
  if (!access || access.workspace.ownerId !== input.userId) return taskDenied();
  const chat = await lockChat(tx, input.chatId);
  if (
    chat.workerId !== input.workerId ||
    chat.workerDirectory !== input.directory ||
    !validChatWorkerDirectory(input.directory) ||
    !chat.workerTools?.includes(input.tool) ||
    (input.grantSignature !== undefined && chat.workerGrant?.signature !== input.grantSignature) ||
    // The stored target re-checked under the lock: a flip since the turn built its tools (or
    // since a preview was staged) must not redirect this stage to another backend.
    (chat.workerExecutionTarget ?? "host") !== (input.executionTarget ?? "host")
  ) {
    return taskDenied();
  }
  return { chat, workspace: access.workspace };
}

/**
 * Stores one sealed stage for its Worker with its durable receipt row, in one transaction. A call
 * keeps its Worker, directory and tool across stages; an apply needs a completed preview of the
 * same call. A stage dispatched before is reported as `replay` and never queued again: its result
 * was sealed to a request key the caller no longer holds. The Worker is woken after commit.
 */
export async function dispatchSealedTask(
  deps: { db: Database; kv: Kv },
  input: SealedDispatch,
): Promise<{ taskId: string; replay: boolean }> {
  if (
    !input.toolCallId ||
    input.toolCallId.length > 128 ||
    !workerChatStageMatchesTool(input.tool, input.stage) ||
    input.encapsulated.byteLength !== WORKER_TASK_ENCAPSULATED_BYTES ||
    input.request.byteLength === 0 ||
    input.request.byteLength > WORKER_SEALED_REQUEST_BYTES
  ) {
    return taskDenied();
  }
  const requestId = await workerChatTaskRequestId(input.chatId, input.toolCallId, input.stage);

  const outcome = await deps.db.transaction(async (tx) => {
    const { workspace } = await authorizeDispatch(tx, input);
    // The request is sealed to one key; a Worker re-paired since could not open it.
    const keys = await certifiedWorkerKeys(tx, workspace, input.workerId);
    if (!keys || keys.keyId !== input.keyId) return taskDenied();

    const stages = await tx
      .select()
      .from(workerChatCalls)
      .where(
        and(
          eq(workerChatCalls.chatId, input.chatId),
          eq(workerChatCalls.toolCallId, input.toolCallId),
        ),
      );
    if (
      stages.some(
        (call) =>
          call.userId !== input.userId ||
          call.workerId !== input.workerId ||
          call.directory !== input.directory ||
          call.tool !== input.tool,
      )
    ) {
      return taskDenied();
    }
    const existing = stages.find((call) => call.stage === input.stage);
    if (existing) return { taskId: existing.taskId, replay: true };
    // The Worker applies only its own preview; this only refuses an apply nothing preceded.
    const preview = stages.find((call) => call.stage === "preview");
    if (input.stage === "apply" && preview?.completionRevision == null) return taskDenied();

    const taskId = newId();
    const inserted = await tx
      .insert(workerTasks)
      .values({
        id: taskId,
        workspaceId: workspace.id,
        workerId: input.workerId,
        requestId,
        chatId: input.chatId,
        userId: input.userId,
        toolCallId: input.toolCallId,
        keyId: input.keyId,
        encapsulated: toBuffer(input.encapsulated),
        request: toBuffer(input.request),
      })
      .onConflictDoNothing()
      .returning({ id: workerTasks.id });
    if (inserted.length === 0) return taskDenied();
    await tx.insert(workerChatCalls).values({
      id: newId(),
      workspaceId: workspace.id,
      chatId: input.chatId,
      userId: input.userId,
      workerId: input.workerId,
      directory: input.directory,
      tool: input.tool,
      toolCallId: input.toolCallId,
      stage: input.stage,
      taskId,
      receiptEpoch: input.receiptEpoch,
    });
    return { taskId, replay: false };
  });

  if (!outcome.replay) await notifyWorkers(deps.kv, [input.workerId], "tasks");
  return outcome;
}

/** A task's terminal state: `result` is the Worker's request-key result, absent if it refused. */
export type SealedOutcome = { ok: boolean; result: Uint8Array | null };

/**
 * The terminal state of a task the user dispatched in this chat, or `null` while it runs or after
 * it was pruned.
 */
export async function sealedTaskOutcome(
  db: Database,
  input: { chatId: string; userId: string; taskId: string },
): Promise<SealedOutcome | null> {
  const [task] = await db
    .select({ status: workerTasks.status, sealedResult: workerTasks.sealedResult })
    .from(workerTasks)
    .where(
      and(
        eq(workerTasks.id, input.taskId),
        eq(workerTasks.chatId, input.chatId),
        eq(workerTasks.userId, input.userId),
      ),
    );
  if (!task || (task.status !== "success" && task.status !== "failed")) return null;
  return { ok: task.status === "success", result: task.sealedResult };
}

/** How long a turn waits for one stage, and how often it re-reads besides the wake. */
const OUTCOME_WAIT_MS = 45_000;
/**
 * Sandbox stages may pay first-create latency (kit pull + microVM boot) inside the claimed task,
 * which legitimately exceeds the host budget. Waiting longer only delays the unknown-outcome
 * answer; it never re-executes anything.
 */
const SANDBOX_OUTCOME_WAIT_MS = 240_000;
const OUTCOME_REREAD_MS = 5_000;

/**
 * Waits for a dispatched task's outcome: woken by the completion over the bus, with a slow re-read
 * because bus delivery is at-most-once. Abort or timeout only stops waiting (`null`); the task may
 * still run, so it is never a reason to retry.
 */
export async function waitForSealedOutcome(
  deps: { db: Database; bus: Bus },
  input: {
    chatId: string;
    userId: string;
    taskId: string;
    executionTarget?: WorkerExecutionTarget;
  },
  signal?: AbortSignal,
): Promise<SealedOutcome | null> {
  const deadline =
    Date.now() + (input.executionTarget === "sandbox" ? SANDBOX_OUTCOME_WAIT_MS : OUTCOME_WAIT_MS);
  return waitForWorkerResult(
    deps.bus,
    input.taskId,
    deadline,
    () => sealedTaskOutcome(deps.db, input),
    signal,
  );
}

/** Shared completion wake and bounded polling. The caller supplies the authorized outcome read. */
export async function waitForWorkerResult(
  bus: Bus,
  taskId: string,
  deadline: number,
  read: () => Promise<SealedOutcome | null>,
  signal?: AbortSignal,
): Promise<SealedOutcome | null> {
  // A wake that arrives between a read and the next wait is kept, not lost.
  let woken = false;
  let wake: (() => void) | undefined;
  const unsubscribe = await bus.subscribe(taskChannel(taskId), () => {
    woken = true;
    wake?.();
  });
  try {
    while (!signal?.aborted && Date.now() < deadline) {
      woken = false;
      const outcome = await read();
      if (outcome) return outcome;
      if (woken) continue;

      const { promise, resolve } = Promise.withResolvers<void>();
      const done = () => resolve();
      const timer = setTimeout(done, Math.min(OUTCOME_REREAD_MS, deadline - Date.now()));
      wake = done;
      signal?.addEventListener("abort", done, { once: true });
      await promise;
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      wake = undefined;
    }
    return null;
  } finally {
    await unsubscribe();
  }
}

/** Deletes terminal tasks older than {@link WORKER_TASK_RETENTION_MS}; receipts stay. */
export async function pruneWorkerTasks(db: Database): Promise<number> {
  const deleted = await db
    .delete(workerTasks)
    .where(
      lte(
        workerTasks.terminalAt,
        sql`now() - make_interval(secs => ${WORKER_TASK_RETENTION_MS / 1000})`,
      ),
    )
    .returning({ id: workerTasks.id });
  const settings = await db
    .delete(workerSkillTasks)
    .where(
      sql`coalesce(${workerSkillTasks.terminalAt},${workerSkillTasks.expiresAt}) <= now() - make_interval(secs => ${WORKER_TASK_RETENTION_MS / 1000})`,
    )
    .returning({ id: workerSkillTasks.id });
  return deleted.length + settings.length;
}

const claimIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const revisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const assignedTaskSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  workspaceId: z.string(),
  chatId: z.string(),
  toolCallId: z.string(),
  status: z.enum(["sent", "processing"]),
  revision: z.number(),
  attempt: z.number(),
  claimId: z.string().nullable(),
  keyId: z.string(),
  encapsulated: z.string(),
  request: z.string(),
});

/** Tasks served per `tasks.assigned` read; the Worker reads again after finishing them. */
const ASSIGNED_PAGE = 4;

/** Machine procedures of the `worker` router (`worker.tasks.*`). */
export const workerTaskProcedures = {
  /**
   * The oldest of the calling Worker's own tasks in `status` (`sent`: not claimed yet;
   * `processing`: claimed, for a restarted process to resume its own claims). Re-read on every
   * `tasks` downlink notice.
   */
  assigned: workerProcedure
    .input(z.object({ status: z.enum(["sent", "processing"]) }))
    .output(z.array(assignedTaskSchema))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select()
        .from(workerTasks)
        .where(and(eq(workerTasks.workerId, ctx.worker.id), eq(workerTasks.status, input.status)))
        .orderBy(asc(workerTasks.createdAt))
        .limit(ASSIGNED_PAGE);
      return rows.map((task) => ({
        id: task.id,
        requestId: task.requestId,
        workspaceId: task.workspaceId,
        chatId: task.chatId,
        toolCallId: task.toolCallId,
        status: task.status as "sent" | "processing",
        revision: task.revision,
        attempt: task.attempt,
        claimId: task.claimId,
        keyId: task.keyId,
        encapsulated: toBase64Url(task.encapsulated),
        request: toBase64Url(task.request),
      }));
    }),

  /**
   * Claims a `sent` task for execution under a per-process `claimId`: one compare-and-set, so of
   * two processes only one runs it. Repeating the claim with the same id returns the claimed task;
   * `null` when it is no longer claimable (claimed elsewhere, terminal or pruned).
   */
  claim: workerProcedure
    .input(z.object({ taskId: z.string().min(1).max(64), claimId: claimIdSchema }))
    .output(z.object({ revision: z.number(), attempt: z.number() }).nullable())
    .mutation(async ({ ctx, input }) => {
      const [claimed] = await ctx.db
        .update(workerTasks)
        .set({
          status: "processing",
          claimId: input.claimId,
          revision: sql`${workerTasks.revision} + 1`,
          attempt: sql`${workerTasks.attempt} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workerTasks.id, input.taskId),
            eq(workerTasks.workerId, ctx.worker.id),
            eq(workerTasks.status, "sent"),
          ),
        )
        .returning({ revision: workerTasks.revision, attempt: workerTasks.attempt });
      if (claimed) return claimed;

      const [own] = await ctx.db
        .select({
          revision: workerTasks.revision,
          attempt: workerTasks.attempt,
          status: workerTasks.status,
          claimId: workerTasks.claimId,
        })
        .from(workerTasks)
        .where(and(eq(workerTasks.id, input.taskId), eq(workerTasks.workerId, ctx.worker.id)));
      if (own?.status === "processing" && own.claimId === input.claimId) {
        return { revision: own.revision, attempt: own.attempt };
      }
      return null;
    }),

  /**
   * Completes a claimed task once. `result` is the Worker's `sealSym` result under the request key
   * (absent only when it could not open the request); `receipt` is the durable receipt sealed to the
   * chat key epoch named at dispatch (required exactly when a result exists). `ok` is the Worker's
   * own status claim. The Worker seals once and retries the same bytes, so an identical repeat, or
   * an acknowledgment after the task was pruned, is answered without changing anything.
   */
  complete: workerProcedure
    .input(
      z.object({
        taskId: z.string().min(1).max(64),
        claimId: claimIdSchema,
        expectedRevision: revisionSchema,
        ok: z.boolean(),
        result: boxField(WORKER_SEALED_RESULT_BYTES).optional(),
        receipt: boxField(WORKER_SEALED_RESULT_BYTES).optional(),
      }),
    )
    .output(z.object({ status: z.enum(["completed", "acknowledged", "discarded"]) }))
    .mutation(async ({ ctx, input }) => {
      if (
        (input.receipt !== undefined) !== (input.result !== undefined) ||
        (input.ok && !input.result)
      ) {
        return taskDenied();
      }
      const status = input.ok ? ("success" as const) : ("failed" as const);
      const revision = input.expectedRevision + 1;
      const now = new Date();

      const completed = await ctx.db.transaction(async (tx) => {
        const [task] = await tx
          .update(workerTasks)
          .set({
            status,
            sealedResult: input.result ? toBuffer(input.result) : null,
            revision,
            updatedAt: now,
            terminalAt: now,
          })
          .where(
            and(
              eq(workerTasks.id, input.taskId),
              eq(workerTasks.workerId, ctx.worker.id),
              eq(workerTasks.claimId, input.claimId),
              eq(workerTasks.status, "processing"),
              eq(workerTasks.revision, input.expectedRevision),
            ),
          )
          .returning({ id: workerTasks.id });
        if (!task) return false;
        await tx
          .update(workerChatCalls)
          .set({
            sealedResult: input.receipt ? toBuffer(input.receipt) : null,
            completionClaimId: input.claimId,
            completionRevision: revision,
          })
          .where(eq(workerChatCalls.taskId, input.taskId));
        return true;
      });
      if (completed) {
        await ctx.bus.publish(taskChannel(input.taskId), "done");
        return { status: "completed" as const };
      }

      // Not completable now: an identical repeat of this Worker's own completion is acknowledged.
      const [call] = await ctx.db
        .select()
        .from(workerChatCalls)
        .where(
          and(
            eq(workerChatCalls.taskId, input.taskId),
            eq(workerChatCalls.workerId, ctx.worker.id),
          ),
        );
      const [task] = await ctx.db
        .select({ id: workerTasks.id })
        .from(workerTasks)
        .where(eq(workerTasks.id, input.taskId));
      // No coordination or receipt record remains to take this payload.
      if (!call && !task) return { status: "discarded" as const };
      if (
        call &&
        call.completionClaimId === input.claimId &&
        call.completionRevision === revision &&
        sameBytes(call.sealedResult, input.receipt)
      ) {
        return { status: "acknowledged" as const };
      }
      throw new TRPCError({ code: "CONFLICT", message: "Stale Worker task revision." });
    }),
};

function sameBytes(left: Uint8Array | null, right: Uint8Array | undefined): boolean {
  if (!left || !right) return !left && !right;
  return equalBytes(left, right);
}
