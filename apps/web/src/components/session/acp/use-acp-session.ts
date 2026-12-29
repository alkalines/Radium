import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import { toast } from "sonner";
import {
  ACP_HISTORY_REQUEST_ITEMS,
  acpAnswerError,
  type AcpCommandPayload,
  type AcpFrameWire,
  type AcpInteractionAnswer,
  type AcpInteractionRequest,
} from "contracts/acp/contract";
import {
  applyAcpFrames,
  emptyAcpTimeline,
  startAcpEpoch,
  type AcpTimeline,
} from "contracts/acp/fold";
import { isWorkerOnline, WORKER_ONLINE_WINDOW_MS } from "contracts/worker/presence";
import { acpChatStatus, acpRunState, createAcpViewModel } from "./view-model";
import type { ChatScope } from "contracts/chatroom/chat";
import { createChatKeys, rememberChatSeed, writableChatKey } from "@/lib/crypto/chat-keys";
import { sealTitle } from "@/lib/crypto/chat-content";
import { currentUserId } from "@/lib/crypto/runtime";
import { KeysLockedError } from "@/lib/crypto/key-manager";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import {
  acpFallbackTitle,
  openAcpError,
  openAcpFrames,
  openAcpInteraction,
  sealAcpAnswer,
  signAcpBinding,
  signAcpCommand,
  type AcpChatContext,
} from "./acp-crypto";

type InteractionRow = RouterOutputs["acp"]["interactions"][number];

/** An open interaction whose request was verified against the chat's Worker and opened. */
export type AcpInteractionView = Omit<InteractionRow, "sealed"> & {
  request: AcpInteractionRequest;
};

/** What `acp.stream` delivers (see `packages/server/src/acp/stream.ts`). */
type AcpStreamEvent =
  | { type: "epoch"; epoch: number }
  | { type: "frame"; frame: AcpFrameWire }
  | { type: "reset" };

const noInteractions: AcpInteractionView[] = [];
/** Quiet time after which a history request counts as finished (or failed, if nothing came). */
const HISTORY_STALL_MS = 15_000;
/** Presence is not pushed: the Worker's last heartbeat is re-read at half its online window. */
const WORKER_STATUS_POLL_MS = WORKER_ONLINE_WINDOW_MS / 2;

function showActionError(error: unknown) {
  toast.error(error instanceof Error ? error.message : "The agent could not complete this action");
}

/**
 * One ACP Session for its screen. Metadata (`acp.session`, `chats.get`) stays loaded and is
 * refreshed by the invalidation feed. Content follows only while `isVisible`: the `acp.stream`
 * subscription (whose open socket is what keeps the Session warm on its Worker), open
 * interactions and the Worker's presence. Frames are verified, opened and folded here
 * (`contracts/acp/fold`); the fold survives hiding, and showing again resumes after the last
 * applied event. Every command is sealed to the Worker and signed (`acp-crypto.ts`).
 */
export function useAcpSession({ chatId, isVisible }: { chatId: string; isVisible: boolean }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const keyStatus = useKeyStatus();
  const unlocked = keyStatus.state === "unlocked";
  const chatInput = { chatId };
  const { data: session, error: sessionError } = useQuery(trpc.acp.session.queryOptions(chatInput));
  const { data: chat, error: chatError } = useQuery(trpc.chats.get.queryOptions(chatInput));
  const { data: rawInteractions } = useQuery(
    trpc.acp.interactions.queryOptions(chatInput, { enabled: isVisible }),
  );
  const { data: worker } = useQuery(
    trpc.acp.workerStatus.queryOptions(chatInput, {
      enabled: isVisible,
      refetchInterval: isVisible ? WORKER_STATUS_POLL_MS : false,
    }),
  );

  const workspaceId = session?.workspace;
  const workerId = session?.workerId;
  const e2eeId = chat?.e2eeId;
  const chatContext = useMemo<AcpChatContext | undefined>(
    () =>
      workspaceId && workerId && e2eeId ? { chatId, workspaceId, workerId, e2eeId } : undefined,
    [chatId, e2eeId, workerId, workspaceId],
  );

  const [timeline, setTimeline] = useState<AcpTimeline>(emptyAcpTimeline);
  const timelineRef = useRef(timeline);
  const [contentError, setContentError] = useState<Error>();
  const [loadingBefore, setLoadingBefore] = useState<number>();
  /** Window start whose history request failed; automatic loading stops there until a retry. */
  const [failedBefore, setFailedBefore] = useState<number>();
  const requestedHistory = useRef(new Set<string>());
  const [now, setNow] = useState(() => Date.now());

  const commitTimeline = useCallback((next: AcpTimeline) => {
    timelineRef.current = next;
    setTimeline(next);
  }, []);

  // Stream state. Events are opened and folded strictly in order by one pump; `lastEventId` is the
  // last event folded, where a re-shown Tab resumes.
  const streamEnabled = isVisible && unlocked && chatContext !== undefined;
  const contextRef = useRef(chatContext);
  contextRef.current = chatContext;
  const queue = useRef<Array<{ id: string; event: AcpStreamEvent }>>([]);
  const pumping = useRef(false);
  const lastEventId = useRef<string | null>(null);
  /** Whether this subscription followed the current epoch live, so a rollover keeps older items. */
  const followingLive = useRef(false);
  /** Epoch whose frames failed to open: later frames of it are dropped until a new epoch. */
  const failedEpoch = useRef<number>(undefined);
  // Changes only while the stream is off, so a running subscription is never restarted by it.
  const [resumeFrom, setResumeFrom] = useState<string | null>(null);

  const startEpoch = useCallback(
    (epoch: number, keepOlder: boolean) => {
      // A reset restarts the same epoch: the fold must forget it to start it over.
      const current = timelineRef.current;
      const base = current.epoch === epoch ? { ...current, epoch: undefined } : current;
      commitTimeline(startAcpEpoch(base, epoch, { keepOlder }));
      failedEpoch.current = undefined;
      followingLive.current = false;
      setContentError(undefined);
      setLoadingBefore(undefined);
      setFailedBefore(undefined);
    },
    [commitTimeline],
  );

  const pump = useCallback(async () => {
    if (pumping.current) return;
    pumping.current = true;
    try {
      while (queue.current.length > 0) {
        const head = queue.current[0];
        if (head.event.type !== "frame") {
          queue.current.shift();
          const epoch = head.event.type === "epoch" ? head.event.epoch : timelineRef.current.epoch;
          // Epoch 0: the Worker has not opened one yet; the next `epoch` event starts it.
          if (epoch !== undefined && epoch > 0) {
            const live = head.event.type === "epoch" && followingLive.current;
            startEpoch(epoch, live && timelineRef.current.hasSnapshot);
          }
          lastEventId.current = head.id;
          continue;
        }

        // Consecutive frames are opened together: a snapshot replay arrives as many at once.
        const batch: Array<{ id: string; frame: AcpFrameWire }> = [];
        while (queue.current[0]?.event.type === "frame") {
          const next = queue.current.shift()!;
          if (next.event.type === "frame") batch.push({ id: next.id, frame: next.event.frame });
        }
        const epoch = timelineRef.current.epoch;
        const chat = contextRef.current;
        if (epoch === undefined || !chat || failedEpoch.current === epoch) continue;
        try {
          const frames = await openAcpFrames(
            chat,
            epoch,
            batch.map((entry) => entry.frame),
          );
          if (timelineRef.current.epoch !== epoch) continue;
          const next = applyAcpFrames(timelineRef.current, frames);
          commitTimeline(next);
          followingLive.current = next.hasSnapshot;
          lastEventId.current = batch.at(-1)!.id;
        } catch (error) {
          failedEpoch.current = epoch;
          setContentError(
            error instanceof Error ? error : new Error("Could not verify the agent's content."),
          );
        }
      }
    } finally {
      pumping.current = false;
    }
  }, [commitTimeline, startEpoch]);

  useEffect(() => {
    if (streamEnabled) return;
    // Hidden, locked or still loading: the next subscription resumes after the last folded event,
    // except after a failure, which reopens the epoch from its start.
    followingLive.current = false;
    queue.current = [];
    if (failedEpoch.current !== undefined) {
      failedEpoch.current = undefined;
      lastEventId.current = null;
      commitTimeline(emptyAcpTimeline);
      setContentError(undefined);
    }
    setResumeFrom(lastEventId.current);
  }, [commitTimeline, streamEnabled]);

  useSubscription(
    trpc.acp.stream.subscriptionOptions(
      { chatId, lastEventId: resumeFrom },
      {
        enabled: streamEnabled,
        onData: ({ id, data }) => {
          queue.current.push({ id, event: data });
          void pump();
        },
        onError: (error) => {
          setContentError(new Error(error.message));
        },
      },
    ),
  );

  const [openedInteractions, setOpenedInteractions] = useState<{
    source: InteractionRow[];
    rows: AcpInteractionView[];
  }>();
  useEffect(() => {
    if (!chatContext || !rawInteractions) return;
    let cancelled = false;
    void Promise.all(
      rawInteractions.map(async (row): Promise<AcpInteractionView | undefined> => {
        try {
          const request = await openAcpInteraction(chatContext, row);
          const { sealed: _sealed, ...rest } = row;
          return { ...rest, request };
        } catch {
          // An unverifiable or unreadable request is dropped: it is never shown or answered.
          return undefined;
        }
      }),
    ).then((rows) => {
      if (!cancelled)
        setOpenedInteractions({
          source: rawInteractions,
          rows: rows.filter((row) => row !== undefined),
        });
    });
    return () => {
      cancelled = true;
    };
    // `keyStatus` re-opens requests that failed while the keys were locked.
  }, [chatContext, rawInteractions, keyStatus]);
  const interactions =
    rawInteractions && openedInteractions?.source === rawInteractions
      ? openedInteractions.rows
      : noInteractions;

  const sealedError = session?.sealedError ?? undefined;
  const [openedError, setOpenedError] = useState<{
    source: NonNullable<typeof sealedError>;
    message: string;
  }>();
  useEffect(() => {
    if (!chatContext || !sealedError) return;
    let cancelled = false;
    openAcpError(chatContext, sealedError).then(
      (message) => {
        if (!cancelled) setOpenedError({ source: sealedError, message });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [chatContext, sealedError, keyStatus]);

  // A paired Worker seals frames and errors only to a chat key epoch bound to this chat, and new
  // chats start with an epoch made before their ID existed. Against an unbound (or rekey-pending)
  // epoch the Worker refuses without a readable error, so the Session would wait for its snapshot
  // forever; a reader starts a bound epoch here instead. Already-bound keys are verified from cache.
  const [keyError, setKeyError] = useState<string>();
  useEffect(() => {
    if (!e2eeId || !unlocked) return;
    let cancelled = false;
    writableChatKey(chatId)
      .catch((error: unknown) => {
        if (error instanceof KeysLockedError) throw error;
        // Another reader (or tab) may have rotated first, which refuses this rotation; the
        // re-read then finds that bound epoch and uses it.
        return writableChatKey(chatId);
      })
      .then(
        () => {
          if (!cancelled) setKeyError(undefined);
        },
        (error: unknown) => {
          if (cancelled || error instanceof KeysLockedError) return;
          setKeyError(
            "Could not prepare this Session's encryption key, so the agent cannot open it.",
          );
        },
      );
    return () => {
      cancelled = true;
    };
  }, [chatId, e2eeId, unlocked]);

  // A Worker re-reporting an error seals it into a new box each time; the last opened text stays
  // until the new box opens.
  const errorMessage = (sealedError ? openedError?.message : undefined) ?? keyError;

  /** Seals and signs a command for this chat's Worker. */
  const signCommand = useCallback(
    (command: AcpCommandPayload, clientId?: string) => {
      if (!workspaceId || !workerId) throw new Error("This agent Session is still loading.");
      return signAcpCommand({ workspaceId, workerId, chatId, command, clientId });
    },
    [chatId, workerId, workspaceId],
  );

  // One request streams every older page. While pages keep arriving it stays in flight; when they
  // stop with more left (item limit, Worker restart), the next request continues from there, and
  // a request that brought nothing at all counts as failed so the reader can retry.
  useEffect(() => {
    if (loadingBefore === undefined) return;
    const timer = window.setTimeout(() => {
      const state = timelineRef.current;
      if (state.windowStart === loadingBefore) {
        requestedHistory.current.delete(`${state.epoch}:${loadingBefore}`);
        setFailedBefore(loadingBefore);
      }
      setLoadingBefore(undefined);
    }, HISTORY_STALL_MS);
    return () => window.clearTimeout(timer);
  }, [loadingBefore, timeline.windowStart]);

  useEffect(() => {
    if (!isVisible) return;
    setNow(Date.now());
    const clock = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(clock);
  }, [isVisible]);

  const loadOlder = useCallback(async () => {
    const state = timelineRef.current;
    if (
      !isVisible ||
      !state.hasMore ||
      state.epoch === undefined ||
      state.windowStart === undefined
    )
      return;
    const key = `${state.epoch}:${state.windowStart}`;
    if (requestedHistory.current.has(key)) return;
    requestedHistory.current.add(key);
    const epoch = state.epoch;
    const before = state.windowStart;
    setFailedBefore(undefined);
    setLoadingBefore(before);
    try {
      // Viewers share history pages: the server keeps one request per page, keyed by this prefix.
      const signed = await signCommand(
        { kind: "history", epoch, before, limit: ACP_HISTORY_REQUEST_ITEMS },
        `history:${chatId}:${epoch}:${before}:${crypto.randomUUID()}`,
      );
      await client.acp.requestHistory.mutate({ chatId, epoch, before, signed });
    } catch (error) {
      requestedHistory.current.delete(key);
      setLoadingBefore(undefined);
      setFailedBefore(before);
      showActionError(error);
    }
  }, [chatId, client, isVisible, signCommand]);

  // Hidden Tabs do not read the Worker's presence, so it is unknown rather than offline.
  const workerKnown = isVisible && worker !== undefined;
  const workerOnline = workerKnown && isWorkerOnline(worker.lastSeenAt, now);
  const historyFailed = failedBefore !== undefined && failedBefore === timeline.windowStart;
  const loadingHistory = timeline.hasSnapshot && timeline.hasMore && workerOnline && !historyFailed;
  // Where the epoch's snapshot began. While older pages stream in, they stay out of the thread and
  // join it in one step at the end, instead of each page shifting the reader's view.
  const [opened, setOpened] = useState<{ epoch: number; start: number }>();
  if (
    timeline.hasSnapshot &&
    timeline.epoch !== undefined &&
    timeline.windowStart !== undefined &&
    opened?.epoch !== timeline.epoch
  )
    setOpened({ epoch: timeline.epoch, start: timeline.windowStart });
  const shownFrom =
    loadingHistory && opened && opened.epoch === timeline.epoch ? opened.start : undefined;
  // The whole conversation shows: older pages are requested until the agent's first item.
  useEffect(() => {
    if (!workerOnline || !timeline.hasSnapshot || !timeline.hasMore) return;
    if (loadingBefore !== undefined || historyFailed) return;
    void loadOlder();
  }, [
    historyFailed,
    loadOlder,
    loadingBefore,
    timeline.hasMore,
    timeline.hasSnapshot,
    timeline.windowStart,
    workerOnline,
  ]);

  const sessionId = session?.sessionId;
  const prompt = useCallback(
    async (text: string) => {
      const signed = await signCommand({ kind: "prompt", prompt: [{ type: "text", text }] });
      // Composer restores the draft and toasts the server's message when this rejects.
      await client.acp.prompt.mutate({ chatId, signed });
      if (sessionId) return;
      // The prompt never reaches the server readable, so the fallback title is sealed here.
      void (async () => {
        const key = await writableChatKey(chatId);
        const sealedTitle = await sealTitle({ title: acpFallbackTitle(text) }, key);
        await client.acp.setFallbackTitle.mutate({ chatId, sealedTitle });
      })().catch(() => {});
    },
    [chatId, client, sessionId, signCommand],
  );
  const cancel = useCallback(async () => {
    try {
      await client.acp.cancel.mutate({ chatId, signed: await signCommand({ kind: "cancel" }) });
    } catch (error) {
      showActionError(error);
    }
  }, [chatId, client, signCommand]);
  const setConfig = useCallback(
    async (configId: string, value: string | boolean) => {
      try {
        const signed = await signCommand({ kind: "set_config", configId, value });
        await client.acp.setConfig.mutate({ chatId, signed });
      } catch (error) {
        showActionError(error);
      }
    },
    [chatId, client, signCommand],
  );
  const setMode = useCallback(
    async (modeId: string) => {
      try {
        const signed = await signCommand({ kind: "set_mode", modeId });
        await client.acp.setMode.mutate({ chatId, signed });
      } catch (error) {
        showActionError(error);
      }
    },
    [chatId, client, signCommand],
  );
  const answer = useCallback(
    async (interactionId: string, response: AcpInteractionAnswer) => {
      try {
        const row = interactions.find((candidate) => candidate.id === interactionId);
        if (!row || !workspaceId || !workerId) throw new Error("This question is no longer open.");
        // The server cannot read a sealed answer, so the browser validates it before sending.
        const invalid = acpAnswerError(row.request, response);
        if (invalid) {
          toast.error(invalid);
          return false;
        }
        const sealed = await sealAcpAnswer({
          workspaceId,
          workerId,
          chatId,
          requestKey: row.requestKey,
          answer: response,
        });
        await client.acp.answer.mutate({ interactionId, sealed });
        return true;
      } catch (error) {
        showActionError(error);
        return false;
      }
    },
    [chatId, client, interactions, workerId, workspaceId],
  );
  const fork = useCallback(async () => {
    try {
      if (!session) throw new Error("This agent Session is still loading.");
      // The fork keeps the source's audience but belongs to the caller, who is not a member.
      const source = await client.e2ee.chatKeys.query({ chatId });
      const scope: ChatScope = source.scope;
      const me = currentUserId();
      const members =
        scope === "shared"
          ? [...new Set([...source.members, source.creatorId])].filter((id) => id !== me)
          : [];
      const keys = await createChatKeys({ workspaceId: session.workspace, scope, members });
      const { chatId: target } = await client.acp.fork.mutate({
        chatId,
        keys: keys.keys,
        ...(scope === "shared" ? { members } : {}),
      });
      rememberChatSeed(target, keys.e2eeId, 1, keys.seed);
      // The Worker seals the fork's frames only to a key epoch bound to the target chat.
      await writableChatKey(target);
      await client.acp.startFork.mutate({
        chatId,
        target,
        binding: await signAcpBinding({
          workspaceId: session.workspace,
          chatId: target,
          e2eeId: keys.e2eeId,
          workerId: session.workerId,
          agentId: session.agentId,
          profile: session.profile,
          cwd: session.cwd,
          scope,
          members,
          version: 1,
        }),
        signed: await signCommand({ kind: "fork", targetChat: target }),
      });
      return target;
    } catch (error) {
      showActionError(error);
      return undefined;
    }
  }, [chatId, client, session, signCommand]);

  const [buildView] = useState(createAcpViewModel);
  const view = useMemo(
    () => buildView(timeline, session?.status, shownFrom),
    [buildView, timeline, session?.status, shownFrom],
  );
  // A snapshot can hold no turn (one oversized item); then the first page that brings one shows.
  if (
    opened &&
    shownFrom !== undefined &&
    view.messages.length === 0 &&
    timeline.windowStart !== undefined &&
    timeline.windowStart < shownFrom
  )
    setOpened({ ...opened, start: timeline.windowStart });

  return {
    session,
    chat,
    unavailable: sessionError !== null || chatError !== null,
    timeline,
    ...view,
    runState: acpRunState(session?.status, session?.stopReason ?? undefined, timeline),
    chatStatus: acpChatStatus(session?.status),
    workerOnline,
    workerKnown,
    workerLastSeenAt: worker?.lastSeenAt ?? undefined,
    workerName: worker?.name ?? undefined,
    interactions,
    contentError,
    errorMessage,
    loadOlder,
    historyFailed,
    loadingHistory,
    prompt,
    cancel,
    setConfig,
    setMode,
    answer,
    fork,
  };
}
