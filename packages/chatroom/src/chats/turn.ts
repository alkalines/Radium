import type { ChatInterruption } from "contracts/chatroom/chat";
import { turnDashboardsSchema } from "contracts/chatroom/dashboards";
import { decodeExactBytes } from "contracts/e2ee/account";
import { workerApprovalsSchema } from "contracts/worker/tasks";
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  generateId,
  isStepCount,
  type ModelMessage,
  safeValidateUIMessages,
  streamText,
  toUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { and, eq, isNull } from "drizzle-orm";
import { ENCRYPTION_PUBLIC_KEY_BYTES } from "radium-crypto";
import { z } from "zod";

import type { SessionNotificationKind } from "contracts/notifications/contract";

import { readSession } from "platform/auth/session";
import { toBuffer } from "platform/db/bytes";
import { newId } from "platform/db/id";
import { type ChatRow, chats } from "platform/db/schema/chats";
import type { CompletionGeneration, CompletionModelContext } from "platform/trpc/context";
import { inlineStoredFiles, linkChatFiles, storedFileIds } from "../files/chat-files";
import {
  type GatewayErrorPayload,
  GatewayInferenceError,
  gatewayErrorPayload,
  upstreamFailureFromError,
} from "gateway/routing/failures";

import type { ChatroomDeps } from "../deps";
import { buildChatTools, type ChatTools } from "../tools/runtime";
import { openUiRepairs } from "../tools/openui-blocks";
import { openUiPrompt } from "../tools/openui-prompt";
import { openUiRepairer, withRepairedPrograms } from "../tools/openui-repair";
import { OPENUI_VERSION } from "../tools/openui-validation";
import { loadWorkspaceAccess, type WorkspaceContext } from "platform/workspaces/access";
import { authorizeChat } from "./access";
import { announceChatChange, chatAudience } from "./audience";
import { acquireGeneration } from "./generation";
import { currentChatPublicKey, lockChat, type PinnedChatRecipient } from "./keys";
import { type MessageHead, saveSealedMessages } from "./messages";
import { type ChatSealing, sealChatTitle } from "./sealing";
import { chatSystemPrompt, resolveSystemPrompt, skillInstructions } from "./system-prompt";
import {
  chatCaptureContext,
  firstUserMessageText,
  generateChatTitle,
  generateChatTitleByExtraction,
  type ChatTitle,
  routableTextModel,
  titleDecisionsModelFor,
  titleModelFor,
} from "./titles";

/**
 * Model calls one request may make before it stops. A request still calling tools at the cap
 * ends with a `step_limit` interruption the Session offers to continue.
 */
const MAX_CHAT_STEPS = 50;
/** Largest accepted request body (the whole history travels with every turn). */
export const MAX_CHAT_REQUEST_BYTES = 16 * 1024 * 1024;

/**
 * `POST /api/chat` body, as `DefaultChatTransport` sends it plus Radium's fields: the model
 * picker's choices, the stored revision of every message the client loaded (`revisions`, so
 * unchanged messages are not resealed) and the chat key the client prepared this turn for
 * (`recipientKey`: the turn is sealed only to exactly that key).
 */
const turnBodySchema = z.object({
  id: z.string().min(1).max(64),
  messages: z.array(z.unknown()).min(1).max(10_000),
  model: z.string().min(1).max(256),
  provider: z.string().max(128).optional(),
  serviceTier: z.string().max(64).optional(),
  inferenceMode: z.string().max(64).optional(),
  reasoningEffort: z.string().max(32).optional(),
  reasoningBudget: z.number().int().positive().optional(),
  revisions: z.record(z.string(), z.number().int().min(0)).optional(),
  /** Worker approval signatures by tool call id; paired Workers verify them. */
  approvals: workerApprovalsSchema.optional(),
  /**
   * Saved dashboards the sender allowed here, opened by their browser: the server cannot. Each is
   * used only while a stored permission covers it.
   */
  dashboards: turnDashboardsSchema.optional(),
  recipientKey: z.object({
    e2eeId: z.string().min(1).max(64),
    epoch: z.number().int().positive(),
    publicKey: z.string().max(Math.ceil((ENCRYPTION_PUBLIC_KEY_BYTES * 4) / 3)),
  }),
});

type MessagePerformance = { averageTps: number; generationTimeMs: number; requestCount: number };

const performanceSchema = z.object({
  averageTps: z.number(),
  generationTimeMs: z.number(),
  requestCount: z.number(),
});

/** Performance carried on a continued assistant message, to accumulate across requests. */
function previousPerformance(message: UIMessage | undefined): MessagePerformance | undefined {
  if (message?.role !== "assistant" || !message.metadata || typeof message.metadata !== "object") {
    return undefined;
  }
  const parsed = performanceSchema.safeParse(
    "performance" in message.metadata ? message.metadata.performance : undefined,
  );
  return parsed.success ? parsed.data : undefined;
}

function aggregatePerformance(
  generations: Array<{ completionTokens: number; generationTimeMs: number }>,
  previous: MessagePerformance | undefined,
): MessagePerformance | undefined {
  const requestCount = generations.length + (previous?.requestCount ?? 0);
  if (requestCount === 0) return previous;
  const tpsTotal = generations.reduce(
    (total, generation) =>
      total +
      (generation.generationTimeMs > 0
        ? generation.completionTokens / (generation.generationTimeMs / 1000)
        : 0),
    (previous?.averageTps ?? 0) * (previous?.requestCount ?? 0),
  );
  return {
    averageTps: tpsTotal / requestCount,
    generationTimeMs:
      generations.reduce((total, generation) => total + generation.generationTimeMs, 0) +
      (previous?.generationTimeMs ?? 0),
    requestCount,
  };
}

/** Explains an HTTP failure without guessing a provider's plan, balance or reset time. */
export function formatInferenceError(details: GatewayErrorPayload): string {
  let fallback: string;
  let action: string;
  switch (details.status) {
    case 429:
      fallback = "The provider's rate limit or usage quota was reached.";
      action = "Try again later or choose another provider/account.";
      break;
    case 401:
      fallback = "The provider could not authenticate the configured credentials.";
      action = "Check or reconnect the provider credentials, or choose another provider/account.";
      break;
    case 402:
      fallback = "The provider rejected the request for a billing or balance reason.";
      action =
        "Check the upstream account's billing or balance, or choose another provider/account.";
      break;
    case 403:
      fallback = "The provider denied access to this request.";
      action =
        "Check the account's permissions and model access, or choose another provider/account.";
      break;
    case 404:
      fallback = "The provider could not find the requested model or endpoint.";
      action = "Check the model configuration or choose another provider.";
      break;
    default:
      if (details.status >= 500) {
        fallback = "The provider or its connection could not complete the inference request.";
        action = "Try again later or choose another provider.";
      } else {
        fallback = "The provider rejected the inference request.";
        action = "Check the request settings and the provider's requirements.";
      }
  }
  const upstream = details.message.trim();
  const code =
    String(details.code) === String(details.status)
      ? `HTTP ${details.status}`
      : `${details.code}, HTTP ${details.status}`;
  return `${upstream || fallback} ${action} (${code})`;
}

/**
 * How one request end leaves its chat: `interrupted` when stopped (or the server went away),
 * `failed` on an error, `step_limit` when the model still called tools at the cap; `null` when
 * it ended normally (finished, or waiting on an approval or question).
 */
function chatInterruption(
  end: { isAborted: boolean; isCancelled?: true; outcome: { status: string }; failed: boolean },
  stepLimitReached: boolean,
): ChatInterruption | null {
  if (end.isAborted || end.isCancelled || end.outcome.status === "aborted") return "interrupted";
  if (end.failed || end.outcome.status === "failed") return "failed";
  if (stepLimitReached) return "step_limit";
  return null;
}

function jsonError(message: string, status: number) {
  return Response.json({ error: { message, code: status } }, { status });
}

type MessagePart = { type: string; state?: unknown; toolName?: unknown };

/** What the end of one Chatroom request reports (`toUIMessageStream`'s `onEnd`). */
export type ChatRequestEnd = {
  /** How the request left its chat (`interrupted` when stopped, `failed` on an error). */
  interruption: ChatInterruption | null;
  outcomeStatus: string;
  responseMessage: { role: string; parts: readonly MessagePart[] };
};

function toolName(part: MessagePart): string | undefined {
  if (part.type === "dynamic-tool") {
    return typeof part.toolName === "string" ? part.toolName : undefined;
  }
  return part.type.startsWith("tool-") ? part.type.slice("tool-".length) : undefined;
}

/**
 * Which notification, if any, the end of one Chatroom request deserves. A stopped or abandoned
 * request notifies nobody: the user stopped it or closed the Tab running it. Pending approvals
 * and questions mirror the web client's `getPendingApprovals`/`getPendingQuestions`
 * (`apps/web/src/components/session/message-parts.ts`), so the notification matches the prompt
 * the Session shows. Reaching the step cap counts as a normal end. (Moved here from the
 * notifications domain on extraction: this is turn-end interpretation, delivery is the port's.)
 */
export function sessionNotificationKind(end: ChatRequestEnd): SessionNotificationKind | undefined {
  if (end.interruption === "interrupted") return undefined;
  if (end.interruption === "failed") return "session_failed";

  const parts = end.responseMessage.role === "assistant" ? end.responseMessage.parts : [];
  if (parts.some((part) => toolName(part) !== undefined && part.state === "approval-requested")) {
    return "session_approval";
  }
  if (parts.some((part) => toolName(part) === "question" && part.state === "input-available")) {
    return "session_question";
  }
  return end.outcomeStatus === "completed" ? "session_finished" : undefined;
}

/**
 * `POST /api/chat`: runs one Chatroom turn of an encrypted chat as a resumable stream
 * (docs/deprecated/tasks/14_Backend_Rewrite.md "Chat streams").
 *
 * 1. Authorizes the chat, takes its generation lease (`409` while another runs) and, in one
 *    transaction, seals the incoming history to the client's pinned chat key and marks the chat
 *    streaming (`active_stream_id`).
 * 2. Runs `streamText` over the workspace Gateway with a server-side abort signal: closing the
 *    sender's Tab does not stop it; `chats.stop` does. The SSE copy feeds `resumable-stream`, so
 *    any Tab resumes it with `GET /api/chat/:id/stream`.
 * 3. On end, seals the reply and clears `active_stream_id` in one transaction, then the stream
 *    ends, then readers are told to refetch.
 */
export async function handleChatTurn(deps: ChatroomDeps, request: Request): Promise<Response> {
  const { auth, db, kv, bus, blobs, secrets, chatStreams } = deps;

  const session = await readSession(auth, request.headers);
  if (!session) return jsonError("Unauthorized", 401);
  const userId = session.identity.id;

  // The HTTP layer never delivers more than `Content-Length` declares; without it (chunked) the
  // body would be read unbounded, so it is required, as for uploads.
  const header = request.headers.get("content-length");
  if (header === null) return jsonError("Content-Length required", 411);
  const declared = Number(header);
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > MAX_CHAT_REQUEST_BYTES) {
    return jsonError("Chat request too large", 413);
  }
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonError("Invalid chat request", 400);
  }
  const body = turnBodySchema.safeParse(raw);
  const recipientKey = body.success
    ? decodeExactBytes(body.data.recipientKey.publicKey, ENCRYPTION_PUBLIC_KEY_BYTES)
    : null;
  if (!body.success || !recipientKey) return jsonError("Invalid chat request", 400);
  const input = body.data;

  const access = await authorizeChat(db, input.id, userId);
  const workspace = access
    ? await loadWorkspaceAccess(db, { workspace: access.workspace.id, userId })
    : null;
  if (!access || !workspace) return jsonError("Chat not found", 404);
  const { chat } = access;
  // ACP turns go through `acp.prompt` to the agent on its Worker.
  if (await deps.acpChat.sessionForChat(db, chat.id)) {
    return jsonError("This chat runs an ACP agent.", 409);
  }

  // Sealed only to the exact key the sender's client prepared, checked again when saving: a
  // rotation or audience change in between fails the turn instead of sealing to another key.
  const pinned: PinnedChatRecipient = {
    userId,
    e2eeId: input.recipientKey.e2eeId,
    epoch: input.recipientKey.epoch,
    publicKey: recipientKey,
  };
  if (!(await currentChatPublicKey(db, chat, access.workspace, pinned))) {
    return jsonError("This chat's key must be rotated before sending.", 409);
  }

  const validated = await safeValidateUIMessages({ messages: input.messages });
  if (!validated.success) return jsonError("Invalid chat messages", 400);
  const messages: UIMessage[] = validated.data.map((message) =>
    message.id ? message : { ...message, id: generateId() },
  );

  const systemPrompt = await resolveSystemPrompt(db, workspace.settings.systemPrompt, input.model);
  // Rich UI follows the chat's own choice, else the workspace default.
  const responseFormat = chat.responseFormat ?? workspace.settings.responseFormat;
  const htmlView = workspace.settings.openUiHtmlView;
  const openUiInstructions = responseFormat === "openui" ? openUiPrompt({ htmlView }) : undefined;
  const tail = messages.at(-1);
  const responseId = tail?.role === "assistant" ? tail.id : generateId();
  let chatTools: ChatTools;
  try {
    chatTools = await buildChatTools(
      { db, kv, bus, secrets, chatTools: deps.chatTools },
      {
        chat,
        workspace: access.workspace,
        userId,
        model: { slug: input.model, provider: input.provider },
        systemPrompt: systemPrompt !== null,
        approvals: new Map(Object.entries(input.approvals ?? {})),
        dashboards: { replyId: responseId, messages, opened: input.dashboards ?? [], htmlView },
      },
    );
  } catch {
    return jsonError("The chat's tools could not be prepared.", 400);
  }
  const { tools, close: closeTools } = chatTools;

  let modelMessages: ModelMessage[];
  try {
    modelMessages = await inlineStoredFiles(
      { db, blobs },
      workspace.id,
      await convertToModelMessages(withRepairedPrograms(messages), { tools }),
    );
    await chatTools.instructions.restore(messages, responseId);
  } catch {
    await closeTools();
    return jsonError("The chat messages could not be prepared.", 400);
  }

  const streamId = newId();
  const generation = await acquireGeneration({ kv, bus }, chat.id, { streamId, userId });
  if (!generation) {
    await closeTools();
    return jsonError("A reply is already being generated for this chat.", 409);
  }

  // The resumable stream exists (its sentinel is set) before `active_stream_id` names it, so a
  // resumer that sees the id always finds the stream; the SSE copy is piped in once it exists.
  const relay = new TransformStream<string, string>();
  let heads: Map<number, MessageHead>;
  try {
    const replay = await chatStreams.createNewResumableStream(streamId, () => relay.readable);
    // The producer keeps its own replay buffer; nothing reads this copy.
    await replay?.cancel();
    heads = await db.transaction(async (tx) => {
      const locked = await lockChat(tx, chat.id);
      const key = await currentChatPublicKey(tx, locked, access.workspace, pinned);
      if (!key) throw new Error("Chat key changed before the turn started");
      const sealing = { workspace: workspace.id, e2eeId: locked.e2eeId, ...key };
      const saved = await saveSealedMessages(tx, chat.id, sealing, {
        messages,
        revisions: input.revisions,
      });
      await linkChatFiles(tx, {
        chatId: chat.id,
        workspaceId: workspace.id,
        userId,
        fileIds: storedFileIds(messages),
      });
      await tx
        .update(chats)
        .set({
          activeStreamId: streamId,
          interruption: null,
          sealedQueue: null,
          sealedQueueEpoch: null,
          lastInteractionAt: new Date(),
        })
        .where(eq(chats.id, chat.id));
      return saved;
    });
  } catch (error) {
    console.error("[chats] turn start failed", error);
    await Promise.all([generation.release(), closeTools(), relay.writable.close()]);
    return jsonError("The chat turn could not be started.", 409);
  }

  const audience = await chatAudience(db, chat, access.workspace);
  await announceChatChange(kv, audience, { id: chat.id, workspaceId: workspace.id });

  const titlePromise =
    chat.sealedTitle === null ? generateTitle(deps, workspace, chat.id, userId, messages) : null;

  const generations: Array<{ completionTokens: number; generationTimeMs: number }> = [];
  const last = messages.at(-1);
  const previous = previousPerformance(last);
  const previousExecutions =
    last?.role === "assistant" &&
    last.metadata &&
    typeof last.metadata === "object" &&
    "gatewayExecutions" in last.metadata &&
    Array.isArray(last.metadata.gatewayExecutions)
      ? last.metadata.gatewayExecutions
      : [];
  const gatewayExecutions: unknown[] = [...previousExecutions];
  const modelContext: CompletionModelContext = {
    workspaceId: workspace.id,
    chat: { chatId: chat.id, userId },
    // Chat content is end-to-end encrypted to the chat key, so telemetry keeps fingerprints,
    // timing and usage only — unless the owner opted into Chatroom recording, in which case
    // the workspace record flags apply and content is sealed to the owner key as for Gateway
    // traffic. Read/export visibility filtering decides who can open it either way.
    capture: chatCaptureContext(workspace, userId),
    onGeneration(generationResult: CompletionGeneration) {
      generations.push({
        completionTokens: generationResult.usage.completion_tokens,
        generationTimeMs: generationResult.genTime,
      });
      gatewayExecutions.push({
        model: generationResult.model ?? input.model,
        provider: generationResult.provider,
        requestedServiceTier: input.serviceTier,
        serviceTier: generationResult.serviceTier,
        estimatedCost: generationResult.estimatedCost,
        reportedCost: generationResult.reportedCost,
        upstreamInferenceCost: generationResult.upstreamInferenceCost,
        costSource: generationResult.costSource,
      });
    },
  };
  const selection = {
    ...(openUiInstructions
      ? {
          openUi: true,
          openUiVersion: OPENUI_VERSION,
          ...(htmlView ? { openUiHtmlView: true } : {}),
        }
      : {}),
    model: input.model,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
    ...(input.inferenceMode ? { inferenceMode: input.inferenceMode } : {}),
  };

  let inferenceError: GatewayErrorPayload | undefined;
  let hasStreamError = false;
  let stepCount = 0;
  let stepLimitReached = false;
  const result = streamText({
    model: deps.completion(modelContext, input.model, {
      provider: input.provider,
      serviceTier: input.serviceTier,
      inferenceMode: input.inferenceMode,
      reasoningEffort: input.reasoningEffort,
      reasoningBudget: input.reasoningBudget,
    }),
    instructions: systemPrompt
      ? chatSystemPrompt({
          model: systemPrompt.model,
          codeMode: chatTools.codeModeInstructions,
          openUi: openUiInstructions,
          catalog: chatTools.catalog,
        })
      : [openUiInstructions, skillInstructions(chatTools.catalog)].filter(Boolean).join("\n\n") ||
        undefined,
    messages: modelMessages,
    prepareStep: ({ messages: stepMessages }) => chatTools.instructions.prepare(stepMessages),
    tools,
    toolApproval: chatTools.toolApproval,
    experimental_toolApprovalSecret: chatTools.approvalSecret,
    stopWhen: isStepCount(MAX_CHAT_STEPS),
    onStepEnd({ finishReason }) {
      stepCount++;
      stepLimitReached = stepCount >= MAX_CHAT_STEPS && finishReason === "tool-calls";
    },
    onError({ error }) {
      inferenceError = gatewayErrorPayload(
        upstreamFailureFromError(error, false),
        error instanceof GatewayInferenceError ? error.details.provider : undefined,
      );
    },
    abortSignal: generation.signal,
  });

  const repairer = openUiInstructions
    ? openUiRepairer({
        htmlView,
        previous: last?.role === "assistant" ? openUiRepairs(last.metadata) : [],
        signal: generation.signal,
        async model() {
          const { openUiRepairModel, defaultModel } = workspace.settings;
          const preferred = openUiRepairModel ?? defaultModel;
          // The chat's own model answers when the preferred one cannot be routed now.
          const slug = (await routableTextModel(db, workspace.id, preferred)) ?? input.model;
          return deps.completion(
            {
              workspaceId: workspace.id,
              chat: { chatId: chat.id, userId },
              capture: chatCaptureContext(workspace, userId),
            },
            slug,
            {},
          );
        },
      })
    : undefined;

  const reasoningStarts = new Map<string, { startedAt: number; index: number }>();
  const reasoningDurations: number[] = [];
  const uiStream = toUIMessageStream({
    stream: repairer ? repairer.watch(result.stream) : result.stream,
    originalMessages: messages,
    generateMessageId: () => responseId,
    sendSources: true,
    sendReasoning: true,
    onError(error) {
      const details = inferenceError ?? gatewayErrorPayload(upstreamFailureFromError(error, false));
      // Streamed to readers only; the saved interruption never stores error text.
      return formatInferenceError(details);
    },
    messageMetadata({ part }) {
      // A failed tool call is the model's to handle; only an error part ends the reply badly.
      if (part.type === "error") hasStreamError = true;
      if (part.type === "reasoning-start") {
        reasoningStarts.set(part.id, { startedAt: Date.now(), index: reasoningDurations.length });
        reasoningDurations.push(0);
      } else if (part.type === "reasoning-end") {
        const timing = reasoningStarts.get(part.id);
        if (timing) {
          reasoningDurations[timing.index] = Math.ceil((Date.now() - timing.startedAt) / 1000);
        }
      }
      const repairs = repairer?.metadata();
      if (part.type === "finish") {
        const performance = aggregatePerformance(generations, previous);
        return {
          ...selection,
          ...repairs,
          ...chatTools.dashboards?.metadata(),
          gatewayExecutions,
          ...chatTools.instructions.metadata(),
          usage: part.totalUsage,
          ...(performance ? { performance } : {}),
        };
      }
      const dashboards = chatTools.dashboards?.metadata();
      return part.type === "start-step"
        ? { ...selection, ...repairs, ...dashboards, ...chatTools.instructions.metadata() }
        : { ...selection, ...repairs, ...dashboards };
    },
    onEnd: async ({ messages: ended, isAborted, isCancelled, outcome, responseMessage }) => {
      let reasoningIndex = 0;
      const originalParts = new Map(messages.map((message) => [message.id, message.parts.length]));
      const withDurations = ended.map((message) => ({
        ...message,
        parts: message.parts.map((part, index) => {
          if (part.type !== "reasoning" || index < (originalParts.get(message.id) ?? 0))
            return part;
          const duration = reasoningDurations[reasoningIndex++];
          return duration === undefined ? part : { ...part, duration };
        }),
      }));
      const interruption = chatInterruption(
        { isAborted, isCancelled, outcome, failed: hasStreamError },
        stepLimitReached,
      );
      let saved = false;
      try {
        saved = await finishTurn(deps, {
          chatId: chat.id,
          workspace,
          userId,
          streamId,
          pinned,
          heads,
          messages: withDurations,
          responseMessageId: responseMessage.id,
          interruption,
          title: titlePromise,
        });
      } finally {
        await Promise.all([generation.release(), closeTools()]);
      }

      // Notifications are a side channel: they never fail the turn, and only a saved reply
      // (the Session the notification opens shows it) notifies.
      const kind = saved
        ? sessionNotificationKind({ interruption, outcomeStatus: outcome.status, responseMessage })
        : undefined;
      if (kind) {
        await deps.notifySession(
          { db, kv },
          { userId, workspaceId: workspace.id, chatId: chat.id, kind },
        );
      }
    },
  });

  // Readers are told to refetch only after the saved reply exists and the stream has ended, so a
  // refetch never races a reply that is not stored yet.
  const ended = new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      if (chunk.type === "error" && inferenceError) {
        controller.enqueue({ type: "data-gateway-error", data: inferenceError, transient: true });
      }
      controller.enqueue(chunk);
    },
    async flush() {
      await announceChatChange(kv, await chatAudience(db, chat, access.workspace), {
        id: chat.id,
        workspaceId: workspace.id,
      }).catch((error: unknown) => console.error("[chats] end invalidation failed", error));
    },
  });

  return createUIMessageStreamResponse({
    stream: uiStream.pipeThrough(ended),
    consumeSseStream: ({ stream }) => {
      // The copy is the resumable stream; it keeps the generation alive after the sender leaves.
      stream.pipeTo(relay.writable, { preventAbort: true }).catch(async (error: unknown) => {
        console.error("[chats] resumable copy failed", error);
        await relay.writable.close().catch(() => {});
      });
    },
  });
}

/**
 * Seals the finished turn to the chat's current key (still the pinned one) and clears the
 * stream in one transaction. A reply that can no longer be sealed (the key changed mid-run) is
 * dropped and the chat marked `failed`. A first turn's title is stored once generated, without
 * holding the stream open for it. Resolves whether the reply was saved.
 *
 * Exported for the host-level regression test of the superseded-turn guard: when the chat row
 * no longer names this stream (`activeStreamId` cleared by the reaper, or a newer turn took
 * the lease and `active_stream_id` after this producer stalled past its lease), the stale
 * turn saves nothing and touches no `activeStreamId`/`interruption` state — the newer turn's
 * sealed history and interruption stand. Aborting on lease loss in `generation.ts` makes this
 * the backstop for a producer that resumed and finished before its next refresh tick.
 */
export async function finishTurn(
  deps: ChatroomDeps,
  turn: {
    chatId: string;
    workspace: WorkspaceContext;
    userId: string;
    streamId: string;
    pinned: PinnedChatRecipient;
    heads: Map<number, MessageHead>;
    messages: UIMessage[];
    responseMessageId: string;
    interruption: ChatInterruption | null;
    title: Promise<ChatTitle | null> | null;
  },
): Promise<boolean> {
  const { db, kv } = deps;
  const workspace = {
    id: turn.workspace.id,
    ownerId: turn.workspace.ownerId,
    keyEpoch: turn.workspace.keyEpoch,
  };
  const ours = and(eq(chats.id, turn.chatId), eq(chats.activeStreamId, turn.streamId));
  let saved: { sealing: ChatSealing; chat: ChatRow } | null;
  try {
    saved = await db.transaction(async (tx) => {
      const chat = await lockChat(tx, turn.chatId);
      // Defense in depth behind the lease-loss abort: once another turn (or the reaper) owns
      // `activeStreamId`, this producer is stale and must not overwrite the sealed history
      // those owners saved, nor the interruption they left. The transaction commits empty.
      if (chat.activeStreamId !== turn.streamId) return null;
      const key = await currentChatPublicKey(tx, chat, workspace, turn.pinned);
      if (!key) throw new Error("Chat sealing key unavailable");
      const sealing = { workspace: workspace.id, e2eeId: chat.e2eeId, ...key };
      await saveSealedMessages(tx, chat.id, sealing, {
        messages: turn.messages,
        revisions: Object.fromEntries(
          [...turn.heads.values()].map((head) => [head.messageId, head.revision]),
        ),
        responseMessageId: turn.responseMessageId,
      });
      await linkChatFiles(tx, {
        chatId: chat.id,
        workspaceId: workspace.id,
        userId: turn.userId,
        fileIds: storedFileIds(turn.messages),
      });
      await tx
        .update(chats)
        .set({
          activeStreamId: null,
          interruption: turn.interruption,
          lastInteractionAt: new Date(),
        })
        .where(ours);
      return { sealing, chat };
    });
  } catch (error) {
    console.error("[chats] the reply could not be saved", error);
    await db.update(chats).set({ activeStreamId: null, interruption: "failed" }).where(ours);
    return false;
  }
  if (!saved) return false;

  const pending = turn.title;
  if (!pending) return true;
  void (async () => {
    const title = await pending;
    if (!title) return;
    const sealed = await sealChatTitle(saved.sealing, title);
    const stored = await db
      .update(chats)
      .set({ sealedTitle: toBuffer(sealed.box), sealedTitleEpoch: sealed.epoch })
      .where(
        and(
          eq(chats.id, turn.chatId),
          isNull(chats.sealedTitle),
          eq(chats.keyEpoch, sealed.epoch),
          eq(chats.rekey, false),
        ),
      )
      .returning({ id: chats.id });
    if (stored.length > 0) {
      await announceChatChange(kv, await chatAudience(db, saved.chat, workspace), {
        id: turn.chatId,
        workspaceId: workspace.id,
      });
    }
  })().catch((error: unknown) => console.error("[chats] storing the title failed", error));
  return true;
}

/**
 * Generates a first turn's title from its first prompt, held only in memory. A configured
 * routable decisions model extracts the title first; any extraction failure (refusal, null
 * fields, unreachable provider) falls through to the LLM title path. Both paths run under the
 * turn's chat-attributed capture context. Failures (no title model, provider errors that may
 * echo the prompt) yield `null` and are logged without detail.
 */
async function generateTitle(
  deps: ChatroomDeps,
  workspace: WorkspaceContext,
  chatId: string,
  userId: string,
  messages: UIMessage[],
): Promise<ChatTitle | null> {
  try {
    const prompt = firstUserMessageText(messages);
    if (!prompt) return null;
    const capture = chatCaptureContext(workspace, userId);
    const decisionsSlug = await titleDecisionsModelFor(deps.db, workspace);
    if (decisionsSlug) {
      try {
        return await generateChatTitleByExtraction(
          deps.decisionsExtraction(
            { workspaceId: workspace.id, chat: { chatId, userId }, capture },
            decisionsSlug,
          ),
          prompt,
        );
      } catch {
        // Extraction failed; the LLM title path below is the fallback.
      }
    }
    const slug = await titleModelFor(deps.db, workspace);
    if (!slug) return null;
    const model = deps.completion(
      {
        workspaceId: workspace.id,
        chat: { chatId, userId },
        capture,
      },
      slug,
      {},
    );
    return await generateChatTitle(model, prompt);
  } catch {
    console.warn("[chats] title generation failed");
    return null;
  }
}
