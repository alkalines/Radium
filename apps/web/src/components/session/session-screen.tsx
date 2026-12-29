import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  DefaultChatTransport,
  getToolName,
  isToolUIPart,
  type ChatStatus,
  type ChatTransport,
  type FileUIPart,
  type ToolUIPart,
  type UIMessage,
} from "ai";
import { useChat } from "@ai-sdk/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { RotateCcwIcon, Undo2Icon } from "lucide-react";
import { toast } from "sonner";
import { legacyAad } from "contracts/e2ee/keys";
import { WORKER_HEARTBEAT_INTERVAL_MS } from "contracts/worker/presence";
import { fromBase64Url, openBox, toBase64Url } from "radium-crypto";

import type { AcpCommandPayload, AcpDraftConfig } from "contracts/acp/contract";
import { DEFAULT_RESPONSE_FORMAT, type ResponseFormat } from "contracts/chatroom/response-format";
import type { ChatScope } from "contracts/chatroom/chat";
import type { DashboardAnswer, DashboardPrompt } from "contracts/chatroom/dashboards";
import {
  type CodeModeInteractionResponse,
  DASHBOARDS_TOOL_SET_ID,
  type ToolSelection,
} from "contracts/chatroom/tools";
import type { ProjectSummary as ProjectRow } from "contracts/projects/project";
import type { ChatWorkerSelection, ChatWorkerSelectionInput } from "contracts/worker/chat-tools";
import type { WorkerApprovalSignature } from "contracts/worker/tasks";
import { workerToolsFor } from "@/components/chatroom/tool-catalog";
import type { RunState } from "@/components/agentic/agent-status";
import { RadiumWordmark } from "@/components/agentic/radium-wordmark";
import { SessionAmbient } from "@/components/agentic/session-ambient";
import { PlaygroundLauncher } from "@/components/gateway/playground/panel";
import {
  inferenceModeTier,
  validInferenceMode,
  validServiceTier,
} from "@/components/models/model-options";
import { ContextUsage } from "@/components/session/context-usage";
import {
  getLastMessageModel,
  getLastMessageProvider,
  getMessageFiles,
  getMessageText,
  getPendingApprovals,
  type PendingApproval,
  getPendingQuestions,
  getToolContinuationKey,
  getUsageMetadata,
  withoutUnfinishedStep,
} from "@/components/session/message-parts";
import { SessionLoading } from "@/components/session/session-loading";
import { SessionThread } from "@/components/session/session-thread";
import {
  answersAutomatically,
  draftToSave,
  hasOtherReaders,
  inOneTab,
} from "@/components/dashboards/automation";
import { DashboardChat } from "@/components/dashboards/dashboard-cards";
import {
  DashboardPermissionPrompt,
  dashboardPromptOf,
} from "@/components/dashboards/permission-prompt";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { TabProjectHint } from "@/components/window/window-tabs";
import { useWorkspacePeople } from "@/components/workspaces/use-workspace-people";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useWorkerPresenceClock } from "@/components/workspaces/worker-presence";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { useSignedIn } from "@/lib/use-signed-in";
import { authClient } from "@/lib/auth-client";
import { variants } from "@/lib/motion";
import { cn } from "@/lib/utils";
import {
  agentAvailability,
  builtInAgent,
  sandboxReasonLabel,
  sessionAgentById,
  workspaceAgents,
  type SessionAgent,
  type SessionProject,
} from "./agents";
import { acpFallbackTitle, publishAcpBinding, signAcpCommand } from "./acp/acp-crypto";
import {
  AcpConfigControls,
  acpDraftSubmitConfig,
  acpGatewayDraftConfig,
  applyAcpDraft,
} from "./acp/config-controls";
import { ApprovalPrompt } from "./approval-gate";
import { fetchChat } from "./chat-fetch";
import { HtmlViewsAllowed, prepareOpenUi, SendFromUi } from "./openui";
import { QUESTION_DISMISSED_MESSAGE, QuestionPrompt } from "./question-prompt";
import { RunInterruptionCard, type RunInterruption } from "./run-interruption";
import { TodoPanel, useTodoTrayItems } from "./todo-list";
import { getLatestTodos } from "./tool-parts";
import {
  Composer,
  ConversationVisibilityMenu,
  type ComposerDraft,
  type ComposerHandle,
  type ComposerMessage,
  type ComposerTextStore,
  ResponseFormatChip,
  ResponseFormatMenuItem,
} from "./composer";
import { ModelPicker, validReasoningEffort } from "./model-picker";
import { SessionContext, SessionWorkerControl } from "./session-context";
import { patchTabState, readTabState, type DraftTabSnapshot } from "./tab-state";
import { ToolsDialog } from "./tools-dialog";
import {
  forgetWorkerApproval,
  recordWorkerApproval,
  signToolApproval,
  signToolGrant,
  workerGrantAction,
  type WorkerAuthorizationTarget,
} from "./worker-authorization";
import { EncryptionNotice } from "@/components/auth/encryption-notice";
import { useKeyStatus } from "@/lib/crypto/use-key-status";
import { keyManager, KeysLockedError } from "@/lib/crypto/key-manager";
import {
  changeChatScope,
  createChatKeys,
  openChatSeed,
  rememberChatSeed,
  writableChatKey,
  type ChatKeysSetupWire,
} from "@/lib/crypto/chat-keys";
import {
  createDashboard,
  openDashboardForTurn,
  openTurnDashboards,
  sealDashboardHandover,
} from "@/lib/crypto/dashboard-keys";
import { useDecryptedNames } from "@/lib/crypto/use-decrypted-names";
import {
  decryptFileUrl,
  openMessages,
  openQueue,
  openTitle,
  sealMessagesForFork,
  sealQueue,
  sealTitle,
  storedFileId,
  type ChatContentKey,
  type ChatQueue,
} from "@/lib/crypto/chat-content";

// A stable identity while the Projects list loads, so the name decryption effect does not restart.
const NO_PROJECTS: ProjectRow[] = [];

/**
 * A user turn the Session reverted to: the messages as they were before (restorable until the next
 * send) and the Composer draft the revert replaced.
 */
type PendingRevert = { messages: UIMessage[]; draft: ComposerDraft };

/** Persisted history as opened on this device, with the stored revision of every message. */
type OpenedHistory = { messages: UIMessage[]; revisions: Record<string, number> };

/**
 * Display hints a Session reports to its Tab in the Tab strip. `project` is `null` without a
 * Project and `undefined` while it is not known yet (the Tab keeps its persisted hint).
 */
export type SessionTabHint = {
  title?: string;
  /** Encrypted titles are display-only and must never enter persisted Tab hints. */
  encrypted?: boolean;
  runState: RunState;
  project?: TabProjectHint | null;
};

/**
 * One Session Tab: the empty draft (New session) and the active conversation in one tree, so the
 * Composer stays mounted (draft text and model choice survive) and docks through a shared
 * `layoutId` when the first message is sent (`docs/Interface_Design.md` §5.3).
 *
 * - Draft (`chatId` undefined): wordmark, ambient glow, Composer, and Project line, centered.
 *   Submitting creates the chat with its keys and the sealed first prompt (`chats.create`) and
 *   calls `onCreated`; the prompt stays visible as a pending turn until the chat's messages
 *   arrive, and the draft's own choices stay on screen until the created chat loads.
 * - Saved: reads `chats.get` for every mounted Tab; history (`chats.messages`) is read only after
 *   the Tab is first active, then stays live until unmount. It seeds `useChat` before sending a
 *   queued prompt once. Turns go to `POST /api/chat` (`DefaultChatTransport`). A generation this
 *   Tab did not start (another Tab, or before a reload) is attached with `resumeStream()`
 *   (`GET /api/chat/:id/stream`, a full replay); a `204` means it already finished, so the saved
 *   history is refetched. The run continues on the server when the Tab closes; Stop ends it for
 *   everyone (`chats.stop`). Losing access shows an inline notice and calls `onUnavailable` once.
 * - A pending tool approval, then a pending `question` call, takes the Composer's place
 *   (`ApprovalPrompt`, `QuestionPrompt`) until it is answered. Code Mode approvals and questions
 *   each run a server deadline, so every live one shows at once instead of in turn. The latest
 *   `todo_write` list docks above that slot while it has open items or the run is working.
 * - Reverting to a user turn drops it and everything after it, puts its text and files back in
 *   the Composer, and offers a Restore card until the next send makes the revert durable.
 * - A turn that stopped short (Stop, a lost server, a request error) shows `RunInterruptionCard`
 *   above the prompt; its Retry continues the turn after the last completed step
 *   (`withoutUnfinishedStep`), unlike the assistant footer's Regenerate.
 *
 * Every chat is end-to-end encrypted: titles, the queued prompt, messages and attachments are
 * sealed on this device, and the server seals a turn only to the chat key this Tab pins for it
 * (`recipientKey`). Accounts without keys cannot start chats.
 *
 * The Window keeps every open Tab mounted, so streams continue in background Tabs without loading
 * content for restored Tabs that have never been opened. `isActive` also gates autofocus and the
 * approval, question, and Retry shortcuts. Context usage sits in the Panel's top-right corner.
 * `onTabHint` reports title, RunState, and Project on change. The callbacks take the Tab id so the
 * Window can pass the same functions to every Tab: the screen is memoized, and with stable props a
 * navigation re-renders only the Tabs whose `isActive` (or requested model/Project) changed.
 *
 * Per-Tab state: model/provider/reasoning choices and a draft's workspace, visibility, Worker,
 * Project, tool override, and reply format are kept in the Tab's snapshot (`tab-state.ts`), keyed
 * by `tabId`. Encrypted draft text stays in memory. The snapshot is restored once after mount and
 * rewritten on change; it never writes workspace or user defaults. Saved chats take visibility,
 * Worker, Project, tools, and reply format from the server, never from the snapshot, and never
 * change Project here (that is a Home action). A chat's reply format (Rich UI or Markdown only) is
 * stored only when it differs from the workspace default (`chats.setResponseFormat`).
 *
 * Workers are owner-only: only the workspace owner sees and changes a Session's Worker and Worker
 * tools (`chats.create` `worker`, `chats.setWorker`), and picking a draft Project preselects its
 * default Worker. The client never sends a Worker directory: the server derives it from the
 * Project folder or the Worker's temp directory. A paired Worker runs an Edit/Create/Bash call
 * only with this browser's signature over the approved input (`approvals` in the turn request, or
 * the Code Mode answer), and Reads only under the owner's standing grant (`chats.setWorkerGrant`).
 * Every Session runs the built-in agent until ACP agents return (T9).
 */
type SessionScreenProps = {
  tabId: string;
  chatId?: string;
  isActive: boolean;
  requestedModel?: string;
  requestedProvider?: string;
  /** Project id a new draft starts in; ignored when the Tab restores choices. */
  requestedProject?: string;
  /** Dashboard a new draft should change; its link opens the prompt. */
  requestedDashboard?: string;
  onTabHint: (tabId: string, hint: SessionTabHint) => void;
  onCreated: (tabId: string, chatId: string) => void;
  /** An agent draft created its chat: the Tab hands over to `AcpSessionScreen`. */
  onAcpCreated: (chatId: string, prompt?: string) => void;
  onUnavailable: (tabId: string) => void;
};

/** `DefaultChatTransport` that reports a resume with nothing to attach to (`204`). */
class SessionTransport extends DefaultChatTransport<UIMessage> {
  private readonly onNoStream: () => void;

  constructor(
    options: ConstructorParameters<typeof DefaultChatTransport<UIMessage>>[0] & {
      onNoStream: () => void;
    },
  ) {
    const { onNoStream, ...rest } = options;
    super(rest);
    this.onNoStream = onNoStream;
  }

  override async reconnectToStream(
    options: Parameters<ChatTransport<UIMessage>["reconnectToStream"]>[0],
  ) {
    const stream = await super.reconnectToStream(options);
    if (!stream) this.onNoStream();
    return stream;
  }
}

export const SessionScreen = memo(function SessionScreen({
  tabId,
  chatId,
  isActive,
  requestedModel,
  requestedProvider,
  requestedProject,
  requestedDashboard,
  onTabHint,
  onCreated,
  onAcpCreated,
  onUnavailable,
}: SessionScreenProps) {
  const navigate = useNavigate();
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const { workspaceId, workspaces } = useWorkspace();
  const { data: authSession } = authClient.useSession();
  const { isAuthenticated, isLoading: isSessionLoading } = useSignedIn();
  const chatInput = { chatId: chatId ?? "" };
  const { data: chat, error: chatError } = useQuery(
    trpc.chats.get.queryOptions(chatInput, { enabled: chatId !== undefined }),
  );
  const keyStatus = useKeyStatus();
  const hasAccountKeys = keyStatus.state === "unlocked" || keyStatus.state === "locked";
  const [contentFailure, setContentFailure] = useState<string>();
  const [persisted, setPersisted] = useState<OpenedHistory>();
  const [queue, setQueue] = useState<ChatQueue>();
  const [openedTitle, setOpenedTitle] = useState<string>();
  // Stored revisions of the messages `useChat` was last seeded with; unchanged ones are not resealed.
  const revisions = useRef<Record<string, number>>({});
  const draftKeys = useRef<
    (ChatContentKey & { keys: ChatKeysSetupWire; seed: Uint8Array }) | undefined
  >(undefined);
  const [sharedMembers, setSharedMembers] = useState<string[]>([]);
  const [draftScope, setDraftScope] = useState<ChatScope>("personal");
  // Restored Tabs need only metadata until opened; keep content live after the first activation.
  const [openedChatId, setOpenedChatId] = useState(isActive ? chatId : undefined);
  if (isActive && chatId && openedChatId !== chatId) setOpenedChatId(chatId);
  const isContentEnabled = chatId !== undefined && (isActive || openedChatId === chatId);
  const {
    data: chatContent,
    error: chatContentError,
    isPending: isChatContentPending,
  } = useQuery(trpc.chats.messages.queryOptions(chatInput, { enabled: isContentEnabled }));
  const isChatUnavailable = Boolean(chatError) || Boolean(chatContentError);
  const { data: keyState } = useQuery(
    trpc.e2ee.chatKeys.queryOptions(chatInput, { enabled: chatId !== undefined }),
  );

  // An existing chat's settings belong to its own workspace; a draft uses the current one.
  const settingsWorkspaceId = chat?.workspace ?? workspaceId;
  const settingsInput = { workspace: settingsWorkspaceId ?? "" };
  const hasSettingsWorkspace = isAuthenticated && settingsWorkspaceId !== undefined;
  const isOwner = workspaces.some(
    (candidate) => candidate.id === settingsWorkspaceId && candidate.role === "owner",
  );
  const { data: workspaceKeyState } = useQuery(
    trpc.e2ee.workspaceKeyState.queryOptions(settingsInput, { enabled: hasSettingsWorkspace }),
  );
  const people = useWorkspacePeople(settingsWorkspaceId);
  const chatWorkspace = chat?.workspace;
  const dashboardChat = useMemo(
    () => (chatId && chatWorkspace ? { chatId, workspace: chatWorkspace } : undefined),
    [chatId, chatWorkspace],
  );

  useEffect(() => {
    draftKeys.current = undefined;
  }, [settingsWorkspaceId, draftScope, sharedMembers]);

  useEffect(() => {
    if (!chatId || !chat || !chatContent) {
      return;
    }
    let cancelled = false;
    const context = { chatId, workspaceId: chat.workspace, e2eeId: chat.e2eeId };
    setContentFailure(undefined);
    void (async () => {
      const [opened, openedQueue, title] = await Promise.all([
        openMessages(chatContent.entries, chatContent.capsules, context),
        chat.sealedQueue ? openQueue(chat.sealedQueue, context) : undefined,
        chat.sealedTitle ? openTitle(chat.sealedTitle, context) : undefined,
      ]);
      await prepareOpenUi(opened.messages);
      if (cancelled) {
        return;
      }
      setPersisted(opened);
      setQueue(openedQueue);
      setOpenedTitle(title?.title);
      // Opt-in local debugging (localStorage "radium-debug-decrypt" = "1"): log decrypted content.
      if (localStorage.getItem("radium-debug-decrypt")) {
        console.log("[decrypt]", chatId, { title: title?.title, messages: opened.messages });
      }
    })().catch((error: unknown) => {
      if (cancelled) {
        return;
      }
      setPersisted(undefined);
      setQueue(undefined);
      setOpenedTitle(undefined);
      // Until the keys of a reloaded page are restored or found locked, the chat is still loading.
      if (error instanceof KeysLockedError && keyManager.getSnapshot().state === "signed-out") {
        return;
      }
      setContentFailure(
        error instanceof KeysLockedError
          ? "Unlock to read"
          : "Could not verify or decrypt this chat.",
      );
    });
    return () => {
      cancelled = true;
    };
  }, [chatId, chat, chatContent, keyStatus]);

  // A legacy keyless chat (imported with custody-sealed history) has no epoch row yet: create
  // its first bound epoch on open so the server releases the history, then refetch it. Locked
  // or failed attempts stay silent here — the send path surfaces real failures.
  useEffect(() => {
    if (!chatId || !keyState || keyStatus.state !== "unlocked") return;
    if (keyState.epochs.some((entry) => entry.epoch === keyState.keyEpoch)) return;
    let cancelled = false;
    void (async () => {
      try {
        await writableChatKey(chatId);
        if (cancelled) return;
        await queryClient.invalidateQueries(trpc.chats.messages.queryFilter({ chatId }));
        await queryClient.invalidateQueries(trpc.e2ee.chatKeys.queryFilter({ chatId }));
        await queryClient.invalidateQueries(trpc.chats.get.queryFilter({ chatId }));
      } catch {
        // Locked or unavailable: opening again (or sending) retries.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chatId, keyState, keyStatus.state, queryClient, trpc]);

  // Converts legacy boxes sealed to a chat key (kind != custody, which the server releases):
  // opens each with the chat seed, reseals title/messages natively, then drops the sidecar.
  // Already-native message ids are skipped, so a retry after a partial failure cannot duplicate.
  useEffect(() => {
    if (!chatId || !keyState || keyStatus.state !== "unlocked") return;
    let cancelled = false;
    void (async () => {
      try {
        const sidecars = await client.chats.legacyCustody.query({ chatId });
        if (cancelled || sidecars.length === 0) return;
        const key = await writableChatKey(chatId);
        const knownIds = new Set((persisted?.messages ?? []).map((message) => message.id));
        const toConvert: UIMessage[] = [];
        const converted: string[] = [];
        for (const sidecar of sidecars) {
          const seed = await openChatSeed(chatId, sidecar.epoch);
          const plaintext = await openBox({
            seed,
            box: fromBase64Url(sidecar.box),
            aad: legacyAad(sidecar.tableName, sidecar.recordId, key.workspaceId),
            pad: "content",
          });
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>;
          } finally {
            plaintext.fill(0);
          }
          if (sidecar.tableName === "aisdk_chats") {
            if (typeof payload.title === "string" && payload.title !== "" && !chat?.sealedTitle) {
              const sealed = await sealTitle(
                {
                  title: payload.title,
                  emoji: typeof payload.emoji === "string" ? payload.emoji : undefined,
                },
                key,
              );
              await client.chats.rename.mutate({
                chatId,
                sealedTitle: { epoch: sealed.epoch, box: sealed.box },
              });
            }
            if (Array.isArray(payload.messages)) {
              for (const [index, message] of payload.messages.entries()) {
                const record = message as Record<string, unknown>;
                const id =
                  typeof record.id === "string" && record.id !== ""
                    ? record.id
                    : `${sidecar.recordId}:${index}`;
                if (!knownIds.has(id)) toConvert.push({ ...record, id } as UIMessage);
              }
            }
          } else if (sidecar.tableName === "chat_messages") {
            const record = payload.message as Record<string, unknown>;
            const id =
              typeof record.id === "string" && record.id !== "" ? record.id : sidecar.recordId;
            if (!knownIds.has(id)) toConvert.push({ ...record, id } as UIMessage);
          }
          converted.push(sidecar.id);
        }
        if (toConvert.length > 0) {
          const sealed = await sealMessagesForFork(toConvert, key);
          await client.chats.convertLegacyMessages.mutate({
            chatId,
            capsule: sealed.capsules[0]!,
            messages: sealed.messages.map((message) => ({
              messageId: message.messageId,
              envelope: message.envelope,
            })),
          });
        }
        for (const sidecarId of converted) {
          await client.chats.dropLegacyCustody.mutate({ chatId, sidecarId });
        }
        if (cancelled) return;
        await queryClient.invalidateQueries(trpc.chats.messages.queryFilter({ chatId }));
        await queryClient.invalidateQueries(trpc.chats.get.queryFilter({ chatId }));
        await queryClient.invalidateQueries(trpc.chats.legacyCustody.queryFilter({ chatId }));
      } catch {
        // Locked or unavailable: opening again (or sending) retries the conversion.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chatId, chat, client, keyState, keyStatus.state, persisted, queryClient, trpc]);

  const [modelOverride, setModelOverride] = useState(requestedModel);
  const [providerOverride, setProviderOverride] = useState(requestedProvider);
  const [serviceTier, setServiceTier] = useState<string>();
  const [inferenceMode, setInferenceMode] = useState<string>();
  const [reasoningEffort, setReasoningEffort] = useState("medium");
  const [reasoningBudget, setReasoningBudget] = useState<number>();
  const [choiceWorkspaceId, setChoiceWorkspaceId] = useState<string | undefined>(
    settingsWorkspaceId,
  );
  const [draftWorker, setDraftWorker] = useState<ChatWorkerSelectionInput | null>(null);
  const [draftProject, setDraftProject] = useState<string | null>(null);
  const [draftTools, setDraftTools] = useState<ToolSelection | null>(null);
  // `null` follows the workspace default; a value is stored only when it differs from it.
  const [draftResponseFormat, setDraftResponseFormat] = useState<ResponseFormat | null>(null);
  const [agentId, setAgentId] = useState<string>(builtInAgent.id);
  const [acpDraft, setAcpDraft] = useState<AcpDraftConfig>({ config: [] });
  const [isTabStateRestored, setIsTabStateRestored] = useState(false);
  const [pendingPrompt, setPendingPrompt] = useState<string>();
  const [isCreating, setIsCreating] = useState(false);
  const [createdChatId, setCreatedChatId] = useState<string>();
  const [createError, setCreateError] = useState<string | null>(null);
  const [pendingRevert, setPendingRevert] = useState<PendingRevert | null>(null);
  const [isScopeSaving, setIsScopeSaving] = useState(false);
  const [isWorkerSaving, setIsWorkerSaving] = useState(false);
  const [isResponseFormatSaving, setIsResponseFormatSaving] = useState(false);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  // Approval signatures by tool call ID; the continuation request carries those it answers.
  const approvalSignatures = useRef(new Map<string, WorkerApprovalSignature>());
  const composerRef = useRef<ComposerHandle>(null);

  // The chat this Tab's draft just created keeps showing the draft's own choices (Project, Worker,
  // tools, model) until the server returns it, so sending never flashes a loading state in between.
  const isLoadingCreatedChat =
    chatId !== undefined && chatId === createdChatId && chat === undefined && !isChatUnavailable;
  const usesDraftChoices = chatId === undefined || isLoadingCreatedChat;

  const {
    data: models,
    error: modelsError,
    isFetching: modelsFetching,
  } = useQuery(
    trpc.gateway.models.available.queryOptions(settingsInput, { enabled: hasSettingsWorkspace }),
  );
  const { data: workspaceDefaults } = useQuery(
    trpc.workspaces.settings.queryOptions(settingsInput, { enabled: hasSettingsWorkspace }),
  );
  const chainOfThoughtEnabled = workspaceDefaults?.enableChainOfThought ?? true;
  const workerToolDefaults = workspaceDefaults?.workerTools;
  const workspaceResponseFormat = workspaceDefaults?.responseFormat ?? DEFAULT_RESPONSE_FORMAT;
  // Owner-only; the same query the Session context uses, so it is fetched once.
  const { data: workers } = useQuery(
    trpc.workers.list.queryOptions(settingsInput, {
      enabled: hasSettingsWorkspace && isOwner,
      refetchInterval: WORKER_HEARTBEAT_INTERVAL_MS,
    }),
  );
  const { data: agentRows } = useQuery(
    trpc.acp.agents.queryOptions(settingsInput, {
      enabled: hasSettingsWorkspace && isOwner && chatId === undefined,
    }),
  );
  const { data: agentDefinitions, isLoading: isAgentCatalogLoading } = useQuery(
    trpc.acp.definitions.queryOptions(settingsInput, {
      enabled: hasSettingsWorkspace && isOwner && chatId === undefined,
    }),
  );
  const agents = workspaceAgents(agentDefinitions, draftWorker?.workerId, agentRows);
  const agent = chatId ? builtInAgent : sessionAgentById(agentId, agents);
  const isAcpDraft = chatId === undefined && agent.protocol === "acp";
  const nativeAcpDefaults =
    agent.protocol === "acp" ? agent.installation?.defaults?.config : undefined;
  const acpProfile = agent.protocol === "acp" ? agent.profile : undefined;
  // The Worker reports only the native profile; a Gateway draft keeps that option structure
  // but lists the Gateway models instead of the agent's native ones.
  const gatewayAcpDefaults = useMemo(
    () =>
      acpProfile === "gateway" ? acpGatewayDraftConfig(nativeAcpDefaults, models ?? []) : undefined,
    [acpProfile, models, nativeAcpDefaults],
  );
  const acpDefaults =
    agent.protocol === "acp" && agent.profile === "native" ? nativeAcpDefaults : gatewayAcpDefaults;
  // Stable while nothing changes, so the agent's (possibly hundreds of) models are not re-mapped.
  const acpDraftConfig = useMemo(
    () => applyAcpDraft(acpDefaults, acpDraft),
    [acpDefaults, acpDraft],
  );
  const workerNow = useWorkerPresenceClock();
  const acpWorker = workers?.find(
    (candidate) => candidate.workerId === draftWorker?.workerId && candidate.status === "active",
  );
  const acpAvailability = agentAvailability(agent, acpWorker, workerNow, agentRows);
  let acpUnavailableReason: string | undefined;
  if (isAcpDraft && acpAvailability !== "ready") {
    if (acpAvailability === "no_worker") {
      acpUnavailableReason = "Choose a Worker for this agent.";
    } else if (acpAvailability === "offline") {
      acpUnavailableReason =
        "This Worker is offline. Choose an online Worker or wait for it to reconnect.";
    } else if (acpAvailability === "needs_auth") {
      acpUnavailableReason = "Sign in to this agent from the Agent picker before sending.";
    } else if (acpAvailability === "gateway_off") {
      acpUnavailableReason =
        "Gateway access is off on this Worker. Turn it on in Settings → Workers.";
    } else if (acpAvailability === "gateway_pending") {
      acpUnavailableReason = "Waiting for the Worker to create its Gateway key.";
    } else if (acpAvailability === "sandbox_binding_unavailable") {
      acpUnavailableReason =
        "A Gateway profile cannot run in a Docker Sandbox yet: no credential binding is available, so the Gateway key stays out of the sandbox. Choose the host Gateway entry.";
    } else if (acpAvailability === "sandbox_too_old") {
      acpUnavailableReason =
        "sbx on this Worker is too old — sandbox agents need sbx 0.39.0 or newer. Update sbx on the Worker, or choose the host entry.";
    } else if (acpAvailability === "sandbox_unavailable") {
      const reason = agent.protocol === "acp" ? agent.installation?.sandbox?.reason : undefined;
      acpUnavailableReason = `${sandboxReasonLabel(reason)}. Choose another Worker, or the host entry.`;
    } else {
      acpUnavailableReason =
        "This agent is unavailable on the selected Worker. Choose another Worker or agent.";
    }
  }
  const setAgent = useCallback((next: SessionAgent) => {
    setAgentId(next.id);
    setAcpDraft({ config: [] });
  }, []);
  useEffect(() => {
    // A restored agent choice is resolved only once the catalog that can name it has loaded.
    if (!isTabStateRestored || !agentDefinitions || chatId) return;
    const restored = sessionAgentById(agentId, agents);
    if (restored.id !== agentId) setAgentId(restored.id);
  }, [agentId, agentDefinitions, agents, chatId, isTabStateRestored]);
  useEffect(() => {
    setAcpDraft({ config: [] });
  }, [draftWorker?.workerId]);
  const { data: projectsData } = useQuery(
    trpc.projects.list.queryOptions(settingsInput, { enabled: hasSettingsWorkspace }),
  );
  // Every use below sees decrypted names; `undefined` still means the list is loading.
  const decryptedProjects = useDecryptedNames(
    projectsData ?? NO_PROJECTS,
    "projects",
    settingsWorkspaceId,
  );
  const projects = projectsData ? decryptedProjects : undefined;

  // Restore this Tab's snapshot once, after mount, so server and client render the same markup.
  // A `/chat?project=` request only seeds a draft that had no saved choices.
  const restoredTabId = useRef<string>(undefined);
  const seedProjectId = useRef(requestedProject);
  const seedDashboardId = useRef(requestedDashboard);
  useEffect(() => {
    if (restoredTabId.current === tabId) return;
    restoredTabId.current = tabId;

    const snapshot = readTabState(tabId);
    if (snapshot) {
      if (snapshot.model) setModelOverride(snapshot.model);
      if (snapshot.provider) setProviderOverride(snapshot.provider);
      if (snapshot.serviceTier) setServiceTier(snapshot.serviceTier);
      if (snapshot.inferenceMode) setInferenceMode(snapshot.inferenceMode);
      if (snapshot.reasoningEffort) setReasoningEffort(snapshot.reasoningEffort);
      if (snapshot.reasoningBudget) setReasoningBudget(snapshot.reasoningBudget);
      if (snapshot.agentId) setAgentId(snapshot.agentId);
    }
    if (chatId === undefined && snapshot?.draft) {
      const draft = snapshot.draft;
      seedProjectId.current = undefined;
      seedDashboardId.current = undefined;
      setChoiceWorkspaceId(draft.workspaceId);
      setDraftScope(draft.scope);
      setSharedMembers(draft.members ?? []);
      setDraftWorker(draft.worker);
      setDraftProject(draft.project);
      setDraftTools(draft.tools);
      setDraftResponseFormat(draft.responseFormat ?? null);
    }
    setIsTabStateRestored(true);
  }, [chatId, tabId]);

  // Model, Worker, Project, and tool choices of a draft belong to a workspace; discard them as it
  // changes. An unknown current workspace (still loading) is not a change: restored choices wait.
  const choicesAreStale =
    chatId === undefined &&
    settingsWorkspaceId !== undefined &&
    choiceWorkspaceId !== settingsWorkspaceId;
  useEffect(() => {
    if (!choicesAreStale) return;
    setChoiceWorkspaceId(settingsWorkspaceId);
    setModelOverride(undefined);
    setProviderOverride(undefined);
    setServiceTier(undefined);
    setInferenceMode(undefined);
    setDraftWorker(null);
    setDraftProject(null);
    setDraftTools(null);
    setDraftResponseFormat(null);
    setSharedMembers([]);
    setAgentId(builtInAgent.id);
    setAcpDraft({ config: [] });
  }, [choicesAreStale, settingsWorkspaceId]);

  // Persist on change, never before the restore (that would overwrite the snapshot with defaults).
  useEffect(() => {
    if (!isTabStateRestored) return;

    let draft: DraftTabSnapshot | undefined;
    if (chatId === undefined && choiceWorkspaceId !== undefined && !choicesAreStale) {
      draft = {
        workspaceId: choiceWorkspaceId,
        scope: draftScope,
        worker: draftWorker,
        members: sharedMembers,
        project: draftProject,
        tools: draftTools,
        ...(draftResponseFormat ? { responseFormat: draftResponseFormat } : {}),
      };
    }
    patchTabState(tabId, {
      ...(hasAccountKeys || chatId ? { text: undefined } : {}),
      model: modelOverride,
      provider: providerOverride,
      serviceTier,
      inferenceMode,
      reasoningEffort,
      reasoningBudget,
      agentId,
      draft,
    });
  }, [
    agentId,
    chatId,
    hasAccountKeys,
    choiceWorkspaceId,
    choicesAreStale,
    draftProject,
    draftScope,
    sharedMembers,
    draftTools,
    draftResponseFormat,
    draftWorker,
    isTabStateRestored,
    modelOverride,
    providerOverride,
    serviceTier,
    inferenceMode,
    reasoningBudget,
    reasoningEffort,
    tabId,
  ]);

  // Apply a `/chat?dashboard=` request: the prompt starts with the dashboard's link, and its tool
  // set is on, since it is off in new chats by default.
  const { data: toolDefaults } = useQuery(
    trpc.tools.defaults.queryOptions(settingsInput, {
      enabled: hasSettingsWorkspace && chatId === undefined && requestedDashboard !== undefined,
    }),
  );
  useEffect(() => {
    const requested = seedDashboardId.current;
    if (!requested || chatId || !isTabStateRestored || choicesAreStale || !toolDefaults) return;
    seedDashboardId.current = undefined;
    const { builtinToolSets, mcpServers } = toolDefaults;
    setDraftTools({
      builtinToolSets: [...new Set([...builtinToolSets, DASHBOARDS_TOOL_SET_ID])],
      mcpServers,
    });
    composerRef.current?.swapDraft({
      text: `Change this dashboard: ${window.location.origin}/dashboards/${requested}\n\n`,
      files: [],
    });
  }, [chatId, choicesAreStale, isTabStateRestored, toolDefaults]);

  const composerTextStore = useMemo<ComposerTextStore>(
    () => ({
      read: () => readTabState(tabId)?.text ?? "",
      write: (text) => patchTabState(tabId, { text: text || undefined }),
    }),
    [tabId],
  );

  // Saved chats read their Project from the server; a draft's Project must exist in its workspace.
  let projectId: string | null = chat?.project ?? null;
  if (usesDraftChoices) projectId = choicesAreStale ? null : draftProject;
  const selectedProject = projects?.find((candidate) => candidate.id === projectId) ?? null;

  // A draft's Project can disappear (deleted, or never in this workspace after a restore).
  useEffect(() => {
    if (chatId || !draftProject || !projects || choicesAreStale) return;
    if (projects.some((candidate) => candidate.id === draftProject)) return;
    setDraftProject(null);
  }, [chatId, choicesAreStale, draftProject, projects]);

  // A draft's Worker can be revoked meanwhile; its chosen tools stay for the next Worker.
  useEffect(() => {
    if (chatId || !draftWorker?.workerId || !workers || choicesAreStale) return;
    const workerId = draftWorker.workerId;
    if (
      workers.some((candidate) => candidate.workerId === workerId && candidate.status === "active")
    )
      return;
    setDraftWorker(draftWorker.tools.length > 0 ? { tools: draftWorker.tools } : null);
  }, [chatId, choicesAreStale, draftWorker, workers]);

  /**
   * Puts the draft in a Project (`null`: No project). For the owner, a Project with a default
   * Worker (or a folder on only one Worker) also preselects that Worker, with the workspace's
   * Worker tool defaults added to the tools already chosen; leaving a Project keeps the Worker.
   */
  const selectDraftProject = useCallback(
    (project: SessionProject | null) => {
      setDraftProject(project?.id ?? null);
      if (!isOwner || !project) return;
      const onlyFolder = project.folders.length === 1 ? project.folders[0] : undefined;
      const workerId = project.defaultWorkerId ?? onlyFolder?.workerId;
      if (workerId === undefined) return;
      setDraftWorker((current) =>
        current?.workerId === workerId
          ? current
          : { workerId, tools: workerToolsFor(workerToolDefaults ?? [], current?.tools ?? []) },
      );
    },
    [isOwner, workerToolDefaults],
  );

  // Apply a `/chat?project=` request once the Projects (and the Worker tool defaults its Worker
  // preselection adds) have loaded for the draft's workspace.
  useEffect(() => {
    const requested = seedProjectId.current;
    if (!requested || chatId || !isTabStateRestored || choicesAreStale) return;
    if (!projects || !workspaceDefaults) return;
    seedProjectId.current = undefined;
    const project = projects.find((candidate) => candidate.id === requested);
    if (project) selectDraftProject(project);
  }, [
    chatId,
    choicesAreStale,
    isTabStateRestored,
    projects,
    selectDraftProject,
    workspaceDefaults,
  ]);

  // A draft's explicit model can disappear from the refreshed list (e.g. provider disabled).
  useEffect(() => {
    if (chatId || !modelOverride || !models || modelsFetching || choicesAreStale) return;
    if (models.some((candidate) => candidate.slug === modelOverride)) return;
    setModelOverride(undefined);
    setProviderOverride(undefined);
  }, [chatId, choicesAreStale, modelOverride, models, modelsFetching]);

  // Resolution order: explicit choice, this chat's last model, its queued model, the workspace
  // default, then the first available model.
  const explicitModel = choicesAreStale ? undefined : modelOverride;
  const explicitProvider = choicesAreStale ? undefined : providerOverride;
  const chatModel = persisted ? getLastMessageModel(persisted.messages) : undefined;
  const chatProvider = persisted ? getLastMessageProvider(persisted.messages) : undefined;
  const queuedModel = queue?.model;
  const queuedProvider = queue?.provider;
  const hasModels = Boolean(models?.length);
  const isModelListLoading =
    models === undefined || (chatId === undefined && (modelsFetching || choicesAreStale));
  const isWaitingForChat =
    chatId !== undefined &&
    !isChatUnavailable &&
    !isLoadingCreatedChat &&
    (chat === undefined || (isContentEnabled && (isChatContentPending || persisted === undefined)));
  const isWaitingForDefault =
    !(chatModel || queuedModel) &&
    (isSessionLoading || (hasSettingsWorkspace && workspaceDefaults === undefined));
  const isModelLoading =
    isModelListLoading ||
    (hasModels && !explicitModel && (isWaitingForChat || isWaitingForDefault));
  const defaultModel = workspaceDefaults?.defaultModel;
  const availableDefaultModel = models?.some((candidate) => candidate.slug === defaultModel)
    ? defaultModel
    : undefined;
  let fallbackModel: string | undefined;
  if (!isModelLoading) fallbackModel = availableDefaultModel ?? models?.[0]?.slug;
  const selectedModel = explicitModel ?? chatModel ?? queuedModel ?? fallbackModel;
  const selectedModelData = models?.find((candidate) => candidate.slug === selectedModel);
  const preferredProvider = explicitProvider ?? chatProvider ?? queuedProvider;
  const selectedProvider = selectedModelData?.providers.some(
    (provider) => provider.id === preferredProvider,
  )
    ? preferredProvider
    : selectedModelData?.providers[0]?.id;
  const selectedTier = validServiceTier(selectedModelData, selectedProvider, serviceTier);
  const selectedMode = validInferenceMode(selectedModelData, selectedProvider, inferenceMode);
  const modeTier = inferenceModeTier(
    selectedModelData?.providers
      .find((provider) => provider.id === selectedProvider)
      ?.inference_modes?.find((mode) => mode.id === selectedMode),
  );
  const effectiveMode = selectedTier && modeTier ? undefined : selectedMode;
  useEffect(() => {
    if (!isModelLoading && serviceTier && !selectedTier) setServiceTier(undefined);
  }, [isModelLoading, selectedTier, serviceTier]);
  useEffect(() => {
    if (!isModelLoading && inferenceMode && !effectiveMode) setInferenceMode(undefined);
  }, [isModelLoading, inferenceMode, effectiveMode]);
  const selectedEffort = validReasoningEffort(selectedModelData, reasoningEffort);
  const selectedBudget =
    selectedModelData?.features?.reasoning_budget && reasoningBudget ? reasoningBudget : undefined;

  // A generation this Tab started or already attached to is never resumed again; cleared once the
  // server reports no generation for the chat.
  const attachedToRun = useRef(false);
  /** The latest reply this Tab received answers a request of this Tab, not one it joined. */
  const sentHere = useRef(false);
  /** Dashboards allowed for the reply being written, sent along when it continues. */
  const allowedForReply = useRef<{ replyId: string; dashboards: string[] }>(undefined);
  const transport = useMemo(
    () =>
      new SessionTransport({
        api: "/api/chat",
        fetch: fetchChat,
        credentials: "include",
        body: {
          model: selectedModel,
          provider: selectedProvider,
          serviceTier: selectedTier,
          inferenceMode: effectiveMode,
          reasoningEffort: selectedEffort,
          reasoningBudget: selectedBudget,
        },
        // Approval continuations and retries carry no per-call body: fall back to the model and
        // provider recorded on the latest assistant turn.
        async prepareSendMessagesRequest({
          api: requestApi,
          body,
          credentials,
          headers,
          id,
          messages,
        }) {
          if (!chatId) throw new Error("Chat is not created yet.");
          // The server seals this turn only to exactly this key; a fresh chat's unbound first
          // epoch is replaced by a bound one here.
          const key = await writableChatKey(chatId);
          attachedToRun.current = true;
          sentHere.current = true;
          // A paired Worker runs an approved call only with the user's signature over its input.
          const lastParts = messages.at(-1)?.parts ?? [];
          const answered = new Set(
            lastParts.flatMap((part) =>
              isToolUIPart(part) && part.state === "approval-responded" && part.approval.approved
                ? [part.toolCallId]
                : [],
            ),
          );
          const approvals = Object.fromEntries(
            [...approvalSignatures.current].filter(([toolCallId]) => answered.has(toolCallId)),
          );
          const allowed = allowedForReply.current;
          const dashboards = await openTurnDashboards(
            chatId,
            allowed && allowed.replyId === messages.at(-1)?.id ? allowed.dashboards : [],
          );
          return {
            api: requestApi,
            body: {
              ...body,
              id,
              messages,
              revisions: revisions.current,
              approvals,
              ...(dashboards.length > 0 ? { dashboards } : {}),
              recipientKey: {
                e2eeId: key.e2eeId,
                epoch: key.epoch,
                publicKey: toBase64Url(key.publicKey),
              },
              model: body?.model ?? getLastMessageModel(messages),
              provider: body?.provider ?? getLastMessageProvider(messages),
            },
            credentials,
            headers,
          };
        },
        onNoStream: () => {
          if (!chatId) return;
          // Nothing runs any more: the saved history is complete, so read it again.
          void queryClient.invalidateQueries(trpc.chats.get.queryFilter({ chatId }));
          void queryClient.invalidateQueries(trpc.chats.messages.queryFilter({ chatId }));
        },
      }),
    [
      chatId,
      queryClient,
      trpc,
      selectedBudget,
      selectedEffort,
      selectedModel,
      selectedProvider,
      selectedTier,
      effectiveMode,
    ],
  );

  // What decides whether this browser may answer for the person (`permissions.policy`).
  const { data: permissionPolicy } = useQuery(
    trpc.permissions.policy.queryOptions(settingsInput, {
      enabled: hasSettingsWorkspace && chatId !== undefined,
    }),
  );
  const ownId = authSession?.user.id;
  const otherReaders = !keyState || !ownId || hasOtherReaders(keyState, ownId);
  const situation = {
    policy: permissionPolicy,
    isUnlocked: keyStatus.state === "unlocked",
    otherReaders,
  };

  // Prevent duplicate sends if the SDK rechecks an answered step before it settles.
  const submittedToolContinuations = useRef(new Set<string>());
  const {
    addToolApprovalResponse,
    addToolOutput,
    clearError,
    error,
    messages,
    regenerate,
    resumeStream,
    sendMessage,
    setMessages,
    status,
    stop,
  } = useChat({
    id: chatId,
    transport,
    sendAutomaticallyWhen: ({ messages: nextMessages }) => {
      const continuationKey = getToolContinuationKey(nextMessages);
      if (!continuationKey || submittedToolContinuations.current.has(continuationKey)) {
        return false;
      }
      submittedToolContinuations.current.add(continuationKey);
      return true;
    },
    onFinish: ({ message, isAbort, isDisconnect, isError, finishReason }) => {
      const draft = draftToSave(
        message.metadata,
        { isAbort, isDisconnect, isError, finishReason },
        { ...situation, isOwnTurn: sentHere.current },
      );
      if (!draft || !chatId || !chat) return;
      createDashboard({
        workspace: chat.workspace,
        chatId,
        draftId: draft.id,
        scope: "personal",
        members: [],
        content: { title: draft.title, program: draft.program },
      }).catch(() => toast.error("Could not save the dashboard. You can save it from its card."));
    },
  });

  const pendingApprovals = getPendingApprovals(messages);
  const pendingQuestions = getPendingQuestions(messages);
  const submittedInteractions = useRef(new Set<string>());
  const [hiddenInteractions, setHiddenInteractions] = useState<ReadonlySet<string>>(new Set());

  // A successful mutation can beat the next stream snapshot. Hide its prompt until the row
  // leaves awaiting, and guard synchronously so keyboard and pointer submits cannot race.
  useEffect(() => {
    const pendingIds = new Set(
      [...getPendingApprovals(messages), ...getPendingQuestions(messages)].flatMap((part) =>
        part.codeModeInteraction ? [part.codeModeInteraction.id] : [],
      ),
    );
    let changed = false;
    for (const id of submittedInteractions.current) {
      if (!pendingIds.has(id)) {
        submittedInteractions.current.delete(id);
        changed = true;
      }
    }
    if (changed) setHiddenInteractions(new Set(submittedInteractions.current));
  }, [messages]);

  const workerTarget: WorkerAuthorizationTarget | undefined =
    chatId && chat?.worker?.workerId && chat.worker.directory
      ? {
          workspaceId: chat.workspace,
          chatId,
          workerId: chat.worker.workerId,
          directory: chat.worker.directory,
          e2eeId: chat.e2eeId,
          ...(chat.worker.executionTarget ? { executionTarget: chat.worker.executionTarget } : {}),
        }
      : undefined;

  /**
   * Sign an approved Worker call. `null`: nothing to sign (no Worker target, or not an
   * approval-gated Worker tool). `false`: refused (locked device, changed chat key).
   */
  async function signApproval(part: ToolUIPart): Promise<WorkerApprovalSignature | null | false> {
    if (!workerTarget) return null;
    try {
      return await signToolApproval(workerTarget, {
        toolName: getToolName(part),
        toolCallId: part.toolCallId,
        input: part.input,
      });
    } catch (error) {
      toast.error(
        error instanceof KeysLockedError
          ? "Unlock this device to approve Worker tools."
          : "Could not sign this approval.",
      );
      return false;
    }
  }

  async function answerApproval(
    part: ToolUIPart,
    response: { id: string; approved: boolean; reason?: string },
  ) {
    if (response.approved) {
      const signed = await signApproval(part);
      if (signed === false) return;
      if (signed) approvalSignatures.current.set(part.toolCallId, signed);
    }
    await addToolApprovalResponse(response);
  }

  async function answerCodeModeApproval(
    id: string,
    part: ToolUIPart,
    response: { approved: boolean; reason?: string },
  ) {
    let signature: Omit<WorkerApprovalSignature, "input"> | undefined;
    if (response.approved) {
      const signed = await signApproval(part);
      if (signed === false) return;
      // The server recorded the input text this prompt shows; only the signature travels.
      if (signed) {
        signature = {
          signature: signed.signature,
          signerKeyId: signed.signerKeyId,
          approvedAt: signed.approvedAt,
        };
      }
    }
    await respondToCodeMode(id, {
      kind: "approval",
      approved: response.approved,
      ...(response.reason ? { reason: response.reason } : {}),
      ...(signature ? { signature } : {}),
    });
  }

  /**
   * Stores the person's answer to a dashboard prompt, then lets the waiting call go on. An
   * allowing answer opens the dashboard first, so a locked device fails before anything changes.
   * Someone who cannot manage the dashboard has nothing to store and can only refuse.
   */
  async function answerDashboardPrompt(
    part: PendingApproval,
    prompt: DashboardPrompt,
    answer: DashboardAnswer,
    canManage: boolean,
  ) {
    const replyId = messages.at(-1)?.id;
    if (!chatId || !chat || !replyId) return;
    const { dashboard } = prompt;
    const opened = answer === "deny" ? undefined : await openDashboardForTurn(dashboard);
    if (canManage) {
      await client.dashboards.answerChat.mutate({ dashboard, chatId, replyId, answer });
    }
    if (opened) {
      // Requests that continue this reply must bring the dashboard along again.
      const earlier = allowedForReply.current;
      const dashboards = earlier?.replyId === replyId ? earlier.dashboards : [];
      allowedForReply.current = { replyId, dashboards: [...dashboards, dashboard] };
    }
    const interaction = part.codeModeInteraction;
    if (interaction?.dashboard) {
      const { publicKey } = interaction.dashboard;
      await respondToCodeMode(
        interaction.id,
        opened
          ? {
              kind: "dashboard",
              allowed: true,
              sealed: await sealDashboardHandover(opened, {
                workspace: chat.workspace,
                chatId,
                publicKey,
              }),
            }
          : { kind: "dashboard", allowed: false },
      );
      // Not delivered: the prompt comes back, also when the policy was answering.
      if (!submittedInteractions.current.has(interaction.id)) {
        setFailedAnswers((current) => new Set(current).add(interaction.id));
      }
      return;
    }
    // One answer covers every command of the step that waits for the same dashboard.
    for (const pending of getPendingApprovals(messages)) {
      if (pending.codeModeInteraction) continue;
      if (dashboardPromptOf(pending)?.dashboard !== dashboard) continue;
      await addToolApprovalResponse({
        id: pending.approval.id,
        approved: opened !== undefined,
      });
    }
  }

  // The person's policy may answer dashboard prompts for them. Prompts it answers stay hidden
  // unless the answer fails, so the person can decide after all.
  const answersForUser = answersAutomatically(situation);
  const startedAnswers = useRef(new Set<string>());
  const [failedAnswers, setFailedAnswers] = useState<ReadonlySet<string>>(new Set());
  const isAnsweredForUser = (part: PendingApproval) =>
    answersForUser && dashboardPromptOf(part) !== undefined && !failedAnswers.has(part.approval.id);
  useEffect(() => {
    if (!answersForUser) return;
    const isReplying = status === "submitted" || status === "streaming";
    const answered = new Set<string>();
    for (const part of pendingApprovals) {
      const prompt = dashboardPromptOf(part);
      const { id } = part.approval;
      // A program waits inside the running reply, a virtual command after the reply paused.
      const isWaiting = isReplying === (part.codeModeInteraction !== undefined);
      if (!prompt || !isWaiting || startedAnswers.current.has(id)) continue;
      startedAnswers.current.add(id);
      if (!part.codeModeInteraction) {
        if (answered.has(prompt.dashboard)) continue;
        answered.add(prompt.dashboard);
      }
      void inOneTab(`radium-dashboard-prompt:${id}`, () =>
        answerDashboardPrompt(part, prompt, "once", true),
      ).catch(() => setFailedAnswers((current) => new Set(current).add(id)));
    }
  });

  // Standing Read authority is signed only for a Worker selection the owner approved on this
  // device by confirming the prompt that names its directory, and re-signed for exactly that
  // selection before half of `WORKER_GRANT_TTL_MS` has passed. A selection served by the server
  // alone is never signed. Hidden Tabs do not sign or write grants.
  const grantedSelection = useRef<{ key: string } | undefined>(undefined);
  useEffect(() => {
    const selection = chat?.worker;
    const reset = () => {
      grantedSelection.current = undefined;
      if (chatId) toast.dismiss(`worker-grant:${chatId}`);
    };
    if (!chatId || !chat || !isActive || !isOwner || keyStatus.state !== "unlocked") {
      reset();
      return;
    }
    if (!selection?.workerId || !selection.directory || !selection.tools.includes("read")) {
      reset();
      return;
    }
    const target: WorkerAuthorizationTarget = {
      workspaceId: chat.workspace,
      chatId,
      workerId: selection.workerId,
      directory: selection.directory,
      e2eeId: chat.e2eeId,
      ...(selection.executionTarget ? { executionTarget: selection.executionTarget } : {}),
    };
    const { userId, keyId } = keyStatus;
    const action = workerGrantAction({
      userId,
      signerKeyId: keyId,
      target,
      selection,
      now: Date.now(),
    });
    if (action === "none") {
      reset();
      return;
    }
    const confirm = action === "confirm";
    const key = JSON.stringify([target, [...selection.tools].sort(), keyId, confirm]);
    if (grantedSelection.current?.key === key) return;
    const attempt = { key };
    grantedSelection.current = attempt;
    const authorize = async () => {
      try {
        const grant = await signToolGrant(target, selection);
        if (grantedSelection.current !== attempt || keyManager.getSnapshot() !== keyStatus) return;
        await client.chats.setWorkerGrant.mutate({
          chatId,
          workerId: target.workerId,
          directory: target.directory,
          grant,
        });
      } catch {
        if (grantedSelection.current === attempt) {
          grantedSelection.current = undefined;
          toast.error("Could not authorize Worker reads. Reopen this session to try again.");
        }
      }
    };
    if (!confirm) {
      void authorize();
      return;
    }
    toast("Allow Worker reads in this chat?", {
      id: `worker-grant:${chatId}`,
      description: `The agent may read files and project skills in ${target.directory}${selection.executionTarget === "sandbox" ? " through Docker Sandbox" : ""} without asking. This includes skills and AGENTS.md from the Worker account’s home, outside the sandbox.`,
      duration: Infinity,
      action: {
        label: "Allow",
        onClick: () => {
          if (grantedSelection.current !== attempt) return;
          recordWorkerApproval(userId, target, selection.tools);
          void authorize();
        },
      },
    });
  }, [chat, chatId, client, isActive, isOwner, keyStatus]);

  async function respondToCodeMode(id: string, response: CodeModeInteractionResponse) {
    if (submittedInteractions.current.has(id)) return;
    submittedInteractions.current.add(id);
    setHiddenInteractions(new Set(submittedInteractions.current));
    try {
      await client.tools.answerInteraction.mutate({ interaction: id, response });
    } catch (error) {
      submittedInteractions.current.delete(id);
      setHiddenInteractions(new Set(submittedInteractions.current));
      toast.error(error instanceof Error ? error.message : "Failed to answer the tool.");
    }
  }

  // Seed useChat once per chat from the saved history; later saves replace the local messages only
  // while nothing runs here and no revert is pending, so live state is never overwritten.
  const [seededChatId, setSeededChatId] = useState<string>();
  const seededHistory = useRef<OpenedHistory>(undefined);
  useEffect(() => {
    if (!chatId || !persisted) return;
    if (seededChatId === chatId) {
      if (seededHistory.current === persisted || status !== "ready" || pendingRevert) return;
      if (chatContent?.activeStream) return;
    }
    seededHistory.current = persisted;
    revisions.current = persisted.revisions;
    setMessages(persisted.messages);
    if (seededChatId !== chatId) setSeededChatId(chatId);
  }, [chatContent, chatId, pendingRevert, persisted, seededChatId, setMessages, status]);

  // Attach to a generation this Tab did not start, once the history it continues is seeded.
  const isRemoteRun = chat?.activeStream === true;
  useEffect(() => {
    if (!isRemoteRun) {
      attachedToRun.current = false;
      return;
    }
    if (!chatId || seededChatId !== chatId || status !== "ready" || attachedToRun.current) return;
    attachedToRun.current = true;
    sentHere.current = false;
    void resumeStream();
  }, [chatId, isRemoteRun, resumeStream, seededChatId, status]);

  useEffect(
    () =>
      keyManager.subscribe(() => {
        if (keyManager.getSnapshot().state === "unlocked") {
          return;
        }
        draftKeys.current = undefined;
        approvalSignatures.current.clear();
        if (!chatId) {
          return;
        }
        void stop();
        setMessages([]);
        setPersisted(undefined);
        setQueue(undefined);
        setOpenedTitle(undefined);
        setPendingRevert(null);
        setPendingPrompt(undefined);
        setSeededChatId(undefined);
        seededHistory.current = undefined;
        revisions.current = {};
        composerRef.current?.swapDraft({ text: "", files: [] });
      }),
    [chatId, setMessages, stop],
  );

  // The todo tray shows the latest list while it has open items; a finished one sinks back. The
  // prompt slot stays squared under it until its exit animation finishes.
  const trayTodos = useTodoTrayItems(getLatestTodos(messages));
  const [isTrayAttached, setIsTrayAttached] = useState(trayTodos !== undefined);
  if (trayTodos && !isTrayAttached) setIsTrayAttached(true);

  // Wait for the seeded render so forks send their history with the queued prompt. Mark before
  // sending so refetches or status changes cannot replay the queued turn.
  const sentQueueChatId = useRef<string>(undefined);
  useEffect(() => {
    if (contentFailure) return;
    if (
      !chatId ||
      seededChatId !== chatId ||
      !queue ||
      isRemoteRun ||
      status !== "ready" ||
      sentQueueChatId.current === chatId
    ) {
      return;
    }
    sentQueueChatId.current = chatId;
    void sendMessage(
      { text: queue.text, files: queue.files.filter(hasFileUrl) },
      {
        body: {
          model: queue.model,
          provider: queue.provider,
          serviceTier: queue.serviceTier,
          inferenceMode: queue.inferenceMode,
          reasoningBudget: queue.reasoningBudget,
          reasoningEffort: queue.reasoningEffort,
        },
      },
    );
  }, [queue, contentFailure, chatId, isRemoteRun, seededChatId, sendMessage, status]);

  const reportedUnavailable = useRef(false);
  useEffect(() => {
    if (!isChatUnavailable || reportedUnavailable.current) return;
    reportedUnavailable.current = true;
    onUnavailable(tabId);
  }, [isChatUnavailable, onUnavailable, tabId]);

  // Once the conversation has had messages, an empty list means every turn was reverted: the
  // first submitted or queued prompt must not come back as a pending turn that blocks sending.
  const [hasHadMessages, setHasHadMessages] = useState(false);
  if (!hasHadMessages && messages.length > 0) setHasHadMessages(true);

  // The submitted or queued prompt shows as the user turn until the conversation has messages.
  let visiblePendingPrompt: string | undefined;
  if (messages.length === 0 && !hasHadMessages) {
    visiblePendingPrompt = pendingPrompt ?? queue?.text;
  }
  const isStarting = isCreating || visiblePendingPrompt !== undefined;
  const isEmpty = chatId === undefined && pendingPrompt === undefined;
  const canExplore = isEmpty && isOwner && !isStarting && !!authSession && !!settingsWorkspaceId;

  // The turn that stopped short: this browser's request error first (it may never have reached
  // the server), else how the server recorded the last request ending, which survives a reload.
  let interruption: RunInterruption | undefined;
  if (error) {
    interruption = { kind: "failed", message: error.message };
  } else if (chat?.interruption && !chat.activeStream) {
    interruption = { kind: chat.interruption };
  }
  const runState = sessionRunState(status, messages, isStarting, interruption, isRemoteRun);

  const submittedTitle = pendingPrompt?.split("\n")[0]?.trim() || undefined;
  // Titles exist only after decryption; an unlocked chat without one is simply untitled.
  const encryptedFallback = keyStatus.state === "unlocked" ? "Encrypted session" : "Locked";
  const title = openedTitle ?? submittedTitle ?? (chatId ? encryptedFallback : undefined);

  // `undefined` while a saved chat or the Projects list is still loading, so the Tab keeps its hint.
  const isProjectKnown =
    (usesDraftChoices || chat !== undefined) && (projectId === null || projects !== undefined);
  const projectHint = useMemo((): TabProjectHint | null | undefined => {
    if (!isProjectKnown) return undefined;
    if (!selectedProject) return null;
    return {
      name: selectedProject.name,
      color: selectedProject.color ?? undefined,
      icon: selectedProject.icon,
    };
  }, [isProjectKnown, selectedProject]);
  useEffect(() => {
    onTabHint(tabId, {
      title,
      encrypted: chatId !== undefined || hasAccountKeys,
      runState,
      project: projectHint,
    });
  }, [chatId, hasAccountKeys, onTabHint, projectHint, runState, tabId, title]);

  /** Send body for one model, omitting reasoning options it does not support. */
  const buildSendBody = useCallback(
    (modelSlug: string) => {
      const modelData = models?.find((candidate) => candidate.slug === modelSlug);
      return {
        model: modelSlug,
        provider: selectedProvider,
        serviceTier: validServiceTier(modelData, selectedProvider, serviceTier),
        inferenceMode: validInferenceMode(modelData, selectedProvider, effectiveMode),
        reasoningEffort: validReasoningEffort(modelData, reasoningEffort),
        reasoningBudget:
          modelData?.features?.reasoning_budget && reasoningBudget ? reasoningBudget : undefined,
      };
    },
    [models, reasoningBudget, reasoningEffort, selectedProvider, serviceTier, effectiveMode],
  );

  /**
   * Starts an agent session: keys, the Session, its signed binding, the draft's config choices and
   * the first prompt as signed commands, then a sealed fallback title. The Tab then hands over to
   * `AcpSessionScreen`; a Session that was created but not started opens too, with the text kept.
   */
  async function submitAcpDraft(text: string) {
    if (agent.protocol !== "acp") return;
    if (!text.trim()) return;
    if (
      !settingsWorkspaceId ||
      !isOwner ||
      choicesAreStale ||
      !draftWorker?.workerId ||
      acpAvailability !== "ready"
    ) {
      setCreateError(
        acpUnavailableReason ??
          "Choose an available Worker and agent before starting this session.",
      );
      throw new Error("ACP session is not ready.");
    }
    setCreateError(null);
    setIsCreating(true);
    setPendingPrompt(text);
    const workspace = settingsWorkspaceId;
    const workerId = draftWorker.workerId;
    let created: string | undefined;
    try {
      const keys = await getDraftKeys();
      const members = draftScope === "shared" ? sharedMembers : [];
      ({ chatId: created } = await client.acp.createSession.mutate({
        workspace,
        scope: draftScope,
        ...(draftScope === "shared" ? { members } : {}),
        ...(selectedProject ? { project: selectedProject.id } : {}),
        keys: keys.keys,
        worker: workerId,
        agentId: agent.agentId,
        profile: agent.profile,
        backend: agent.backend,
      }));
      const createdChat = created;
      rememberChatSeed(createdChat, keys.e2eeId, 1, keys.seed);
      draftKeys.current = undefined;
      const signCommand = (command: AcpCommandPayload) =>
        signAcpCommand({ workspaceId: workspace, workerId, chatId: createdChat, command });
      // The draft epoch was made before the chat ID existed; the Worker seals frames only to an
      // epoch bound to this chat, so sign the binding and bind one before the first command.
      await publishAcpBinding({
        chatId: createdChat,
        e2eeId: keys.e2eeId,
        scope: draftScope,
        members,
        version: 1,
      });
      const boundKey = await writableChatKey(createdChat);
      // The choices made before the Session existed travel as commands, in order, before the prompt.
      for (const option of acpDraftSubmitConfig(acpDefaults, acpDraft, agent.profile)) {
        const signed = await signCommand({
          kind: "set_config",
          configId: option.configId,
          value: option.value,
        });
        await client.acp.setConfig.mutate({ chatId: createdChat, signed });
      }
      if (acpDraft.modeId) {
        const signed = await signCommand({ kind: "set_mode", modeId: acpDraft.modeId });
        await client.acp.setMode.mutate({ chatId: createdChat, signed });
      }
      const signed = await signCommand({ kind: "prompt", prompt: [{ type: "text", text }] });
      await client.acp.prompt.mutate({ chatId: createdChat, signed });
      // The prompt never reaches the server readable, so the fallback title is sealed here.
      void sealTitle({ title: acpFallbackTitle(text) }, boundKey)
        .then((sealedTitle) =>
          client.acp.setFallbackTitle.mutate({ chatId: createdChat, sealedTitle }),
        )
        .catch(() => {});
      setCreatedChatId(createdChat);
      onAcpCreated(createdChat, text);
    } catch (caughtError) {
      const message =
        caughtError instanceof Error ? caughtError.message : "Could not start the agent session.";
      if (created) {
        // A created Session survives a failed binding or command: open it, keeping the text to retry.
        composerRef.current?.swapDraft({ text, files: [] });
        toast.error(message);
        onAcpCreated(created);
      } else {
        setPendingPrompt(undefined);
        setCreateError(message);
      }
      throw caughtError;
    } finally {
      setIsCreating(false);
    }
  }

  async function submitDraft({ text, files }: ComposerMessage) {
    if (agent.protocol === "acp") return submitAcpDraft(text);
    if (!text && files.length === 0) return;
    if (!settingsWorkspaceId || !selectedModel || !selectedModelData) {
      setCreateError("Your account is not ready for chat yet.");
      throw new Error("Chat is not ready.");
    }

    const workerSelection = isOwner && !choicesAreStale ? draftWorker : null;
    const toolOverride = choicesAreStale ? null : draftTools;
    const responseFormat = choicesAreStale ? null : draftResponseFormat;
    setCreateError(null);
    setIsCreating(true);
    setPendingPrompt(text);
    try {
      const keys = await getDraftKeys();
      const queued: ChatQueue = {
        text,
        files,
        model: selectedModel,
        provider: selectedProvider,
        serviceTier: selectedTier,
        inferenceMode: effectiveMode,
        reasoningEffort: selectedEffort,
        reasoningBudget: selectedBudget,
        webSearch: false,
      };
      const { id } = await client.chats.create.mutate({
        workspace: settingsWorkspaceId,
        scope: draftScope,
        ...(draftScope === "shared" ? { members: sharedMembers } : {}),
        keys: keys.keys,
        ...(selectedProject ? { project: selectedProject.id } : {}),
        ...(workerSelection ? { worker: workerSelection } : {}),
        ...(responseFormat ? { responseFormat } : {}),
        files: fileIds(files),
        sealedQueue: await sealQueue(queued, keys),
      });
      rememberChatSeed(id, keys.e2eeId, 1, keys.seed);
      draftKeys.current = undefined;
      // Only a draft whose tools were changed carries an override; otherwise the chat follows
      // the workspace defaults. Set before the first turn runs.
      if (toolOverride) {
        await client.tools.setChatTools.mutate({ chatId: id, selection: toolOverride });
      }
      setCreatedChatId(id);
      onCreated(tabId, id);
    } catch (caughtError) {
      setPendingPrompt(undefined);
      setCreateError(caughtError instanceof Error ? caughtError.message : "Something went wrong.");
      throw caughtError;
    } finally {
      setIsCreating(false);
    }
  }

  async function getDraftKeys() {
    if (!settingsWorkspaceId) {
      throw new Error("Choose a workspace first.");
    }
    if (keyStatus.state === "signed-out") {
      throw new Error("Waiting for encryption status.");
    }
    if (keyStatus.state === "no-keys") {
      throw new Error("Set up encryption for your account to start chats.");
    }
    if (draftScope === "workspace" && workspaceKeyState?.keyEpoch == null) {
      throw new Error("Workspace chats need the workspace's encryption keys.");
    }
    if (!draftKeys.current) {
      const created = await createChatKeys({
        workspaceId: settingsWorkspaceId,
        scope: draftScope,
        members: sharedMembers,
      });
      draftKeys.current = { ...created, workspaceId: settingsWorkspaceId };
    }
    return draftKeys.current;
  }

  async function attachmentKey(): Promise<ChatContentKey> {
    try {
      return chatId ? await writableChatKey(chatId) : await getDraftKeys();
    } catch (error) {
      setCreateError(
        error instanceof KeysLockedError
          ? "Unlock to create encryption keys."
          : error instanceof Error
            ? error.message
            : "Could not prepare chat encryption.",
      );
      throw error;
    }
  }

  function submitTurn({ text, files }: ComposerMessage) {
    if ((!text && files.length === 0) || !selectedModel) return;
    // Sending makes a revert durable: the request carries the shortened history.
    setPendingRevert(null);
    void sendMessage({ text, files }, { body: buildSendBody(selectedModel) });
  }

  function handleRegenerate(message: UIMessage) {
    if (!selectedModel) return;
    setPendingRevert(null);
    void regenerate({ messageId: message.id, body: buildSendBody(selectedModel) });
  }

  /**
   * Retry from the interruption card: the stopped turn continues instead of starting over. Its
   * unfinished step is dropped and the conversation is resent without a new user message, so the
   * reply picks up after its last completed step, with the model selected now.
   */
  function continueInterruptedTurn() {
    if (!selectedModel || status === "submitted" || status === "streaming") return;
    setMessages(withoutUnfinishedStep(messages));
    void sendMessage(undefined, { body: buildSendBody(selectedModel) });
  }

  /** Stops the run for everyone: the server's generation ends, not just this Tab's stream. */
  function stopRun() {
    void stop();
    if (!chatId) return;
    client.chats.stop.mutate({ chatId }).catch(() => {
      toast.error("Could not stop the run.");
    });
  }

  /**
   * Reverts to a user turn: it and every later message leave the thread, and its text and files
   * replace the Composer draft. Nothing is persisted until the next send, so the first revert's
   * snapshot (messages and the draft it replaced) stays restorable across further reverts.
   */
  async function handleRevert(message: UIMessage) {
    if (status === "submitted" || status === "streaming") return;
    const index = messages.findIndex((candidate) => candidate.id === message.id);
    if (index === -1) return;
    // A message exists only in a saved chat; capture the workspace for the async callbacks.
    const revertWorkspaceId = settingsWorkspaceId;
    if (!chatId || !revertWorkspaceId) return;

    const files = await Promise.all(
      getMessageFiles(message).map((part) => toComposerFile(part, revertWorkspaceId)),
    );
    const replacedDraft = composerRef.current?.swapDraft({
      text: getMessageText(message),
      files,
    });
    setPendingRevert(
      (current) => current ?? { messages, draft: replacedDraft ?? { text: "", files: [] } },
    );
    setMessages(messages.slice(0, index));
    clearError();
  }

  function restoreRevert() {
    if (!pendingRevert) return;
    setMessages(pendingRevert.messages);
    composerRef.current?.swapDraft(pendingRevert.draft);
    setPendingRevert(null);
  }

  /**
   * Forks into a fresh chat and opens it. A user turn forks with the prior history and re-queues
   * that turn for the chosen model; an assistant turn forks the conversation up to and including
   * it, and the chosen model is preselected for the next turn. The history is resealed to the
   * fork's own key; attachments keep their URLs, which carry their own keys.
   */
  async function handleFork(message: UIMessage, forkModel: string) {
    if (!settingsWorkspaceId || !chatId) return;
    const index = messages.findIndex((candidate) => candidate.id === message.id);
    if (index === -1) return;

    const scope = chat?.scope ?? "personal";
    const members = scope === "shared" ? (keyState?.members ?? []) : undefined;
    const history = messages.slice(0, index + (message.role === "assistant" ? 1 : 0));
    const forkModelData = models?.find((candidate) => candidate.slug === forkModel);
    const forkQueue: ChatQueue | undefined =
      message.role === "assistant"
        ? undefined
        : {
            text: getMessageText(message),
            files: getMessageFiles(message),
            model: forkModel,
            provider: selectedProvider,
            serviceTier: validServiceTier(forkModelData, selectedProvider, serviceTier),
            inferenceMode: validInferenceMode(forkModelData, selectedProvider, effectiveMode),
            reasoningEffort: validReasoningEffort(forkModelData, reasoningEffort),
            reasoningBudget: forkModelData?.features?.reasoning_budget
              ? reasoningBudget
              : undefined,
            webSearch: false,
          };
    const keys = await createChatKeys({ workspaceId: settingsWorkspaceId, scope, members });
    const forkKey = { ...keys, workspaceId: settingsWorkspaceId };
    const sealed = await sealMessagesForFork(history, forkKey);
    const { id: newChatId } = await client.chats.fork.mutate({
      workspace: settingsWorkspaceId,
      scope,
      ...(members ? { members } : {}),
      keys: keys.keys,
      ...(chat?.project ? { project: chat.project } : {}),
      ...(chat?.responseFormat ? { responseFormat: chat.responseFormat } : {}),
      files: fileIds([...history.flatMap(getMessageFiles), ...(forkQueue?.files ?? [])]),
      capsules: sealed.capsules,
      messages: sealed.messages,
      ...(forkQueue ? { sealedQueue: await sealQueue(forkQueue, forkKey) } : {}),
    });
    rememberChatSeed(newChatId, keys.e2eeId, 1, keys.seed);
    patchTabState(`chat-${newChatId}`, {
      serviceTier: validServiceTier(forkModelData, selectedProvider, serviceTier),
      inferenceMode: validInferenceMode(forkModelData, selectedProvider, effectiveMode),
    });

    await navigate({
      to: "/chat/$chatId",
      params: { chatId: newChatId },
      search: { model: forkModel, provider: selectedProvider },
    });
  }

  async function changeScope(scope: ChatScope, members = sharedMembers) {
    if (!chatId) {
      setDraftScope(scope);
      setSharedMembers(members);
      return;
    }
    if (!chat?.canManageScope || isScopeSaving) return;
    setIsScopeSaving(true);
    try {
      await changeChatScope({ chatId, scope, members: scope === "shared" ? members : undefined });
    } catch (caughtError) {
      toast.error(
        caughtError instanceof Error ? caughtError.message : "Failed to update chat visibility.",
      );
    } finally {
      setIsScopeSaving(false);
    }
  }

  /** Draft: local state. Saved chat: `chats.setWorker` (owner managing the chat). */
  async function changeWorker(selection: ChatWorkerSelectionInput | null) {
    if (!chatId) {
      setDraftWorker(selection);
      return;
    }
    if (!chat?.canManage || isWorkerSaving) return;
    setIsWorkerSaving(true);
    try {
      // A new pick drops the old approval; its server-derived directory needs a fresh confirmation.
      if ("userId" in keyStatus) forgetWorkerApproval(keyStatus.userId, chat.workspace, chatId);
      await client.chats.setWorker.mutate({ chatId, selection });
    } catch (caughtError) {
      toast.error(caughtError instanceof Error ? caughtError.message : "Failed to update Worker.");
    } finally {
      setIsWorkerSaving(false);
    }
  }

  /**
   * Draft: local state. Saved chat: `chats.setResponseFormat`, shown at once and rolled back when
   * the server refuses. The workspace default is stored as `null` so the chat keeps following it.
   */
  async function changeResponseFormat(format: ResponseFormat | null) {
    const stored = format === workspaceResponseFormat ? null : format;
    if (!chatId) {
      setDraftResponseFormat(stored);
      return;
    }
    if (!chat?.canManage || isResponseFormatSaving) return;
    const queryKey = trpc.chats.get.queryKey({ chatId });
    setIsResponseFormatSaving(true);
    queryClient.setQueryData(queryKey, { ...chat, responseFormat: stored });
    try {
      await client.chats.setResponseFormat.mutate({ chatId, responseFormat: stored });
    } catch (caughtError) {
      queryClient.setQueryData(queryKey, chat);
      toast.error(
        caughtError instanceof Error ? caughtError.message : "Failed to update the reply format.",
      );
    } finally {
      setIsResponseFormatSaving(false);
    }
  }

  // Thread callbacks keep one identity for the Tab's lifetime and call the latest handlers, so a
  // Tab switch (only `isActive` changes) does not re-render every memoized message.
  const latestThreadHandlers = useRef({ handleRegenerate, handleRevert, handleFork });
  useLayoutEffect(() => {
    latestThreadHandlers.current = { handleRegenerate, handleRevert, handleFork };
  });
  const threadActions = useMemo(
    () => ({
      onCopy: copyMessageText,
      onRevert: (message: UIMessage) => {
        void latestThreadHandlers.current.handleRevert(message).catch(() => {
          toast.error("Unable to read the attachments. The conversation was not changed.");
        });
      },
      onRegenerate: (message: UIMessage) => latestThreadHandlers.current.handleRegenerate(message),
      onFork: (message: UIMessage, forkModel: string) => {
        void latestThreadHandlers.current
          .handleFork(message, forkModel)
          .catch((caughtError: unknown) => {
            toast.error(
              caughtError instanceof Error ? caughtError.message : "Failed to fork chat.",
            );
          });
      },
    }),
    [],
  );

  if (isChatUnavailable) {
    return (
      <div className="flex h-full items-center justify-center p-4">
        <Alert className="max-w-md" variant="destructive">
          <AlertTitle>Chat unavailable</AlertTitle>
          <AlertDescription>
            This chat is no longer available to your account. The workspace may have changed or your
            membership may have been removed.
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (chatId && contentFailure) {
    return (
      <div className="flex h-full items-center justify-center gap-3 p-4">
        <span className="text-sm text-muted-foreground">{contentFailure}</span>
        {contentFailure === "Unlock to read" ? <EncryptionNotice /> : null}
      </div>
    );
  }

  const isRunning = status === "submitted" || status === "streaming";
  const canSend =
    chatId === undefined
      ? isAcpDraft
        ? Boolean(
            settingsWorkspaceId && isOwner && acpAvailability === "ready" && draftWorker?.workerId,
          ) && !isCreating
        : // The resolved agent is built-in here; a restored ACP choice waits only while the catalog
          // that can resolve it loads, never on a catalog this account cannot read or that failed.
          Boolean(settingsWorkspaceId && selectedModelData) &&
          !isModelLoading &&
          !isCreating &&
          (agentId === builtInAgent.id || !isAgentCatalogLoading)
      : chat !== undefined &&
        seededChatId === chatId &&
        status === "ready" &&
        !isRemoteRun &&
        Boolean(selectedModel) &&
        !isStarting;
  const latestUsage = findLatestUsage(messages);
  const maxTokens = selectedModelData?.providers.find(
    (provider) => provider.id === selectedProvider,
  )?.context;
  const canManageChat = usesDraftChoices || chat?.canManage === true;
  // ACP agents format their own replies; Rich UI applies to the built-in agent only.
  const hasResponseFormat = !isAcpDraft && !chat?.agent;
  let chosenResponseFormat: ResponseFormat | null = chat?.responseFormat ?? null;
  if (usesDraftChoices) chosenResponseFormat = choicesAreStale ? null : draftResponseFormat;
  const responseFormat = chosenResponseFormat ?? workspaceResponseFormat;
  const canChangeResponseFormat = canManageChat && !isResponseFormatSaving;
  let workerSelection: ChatWorkerSelection | null = chat?.worker ?? null;
  if (usesDraftChoices) workerSelection = choicesAreStale ? null : draftWorker;
  const isWorkerBusy = isWorkerSaving || (chatId !== undefined && status !== "ready");
  // Code Mode prompts wait inside this Tab's live request; a stopped or saved run cannot answer.
  // Each runs its own server deadline, so all of them show together; none waits hidden in a queue.
  const codeModeApprovals = pendingApprovals.flatMap((part) =>
    part.codeModeInteraction &&
    isRunning &&
    !hiddenInteractions.has(part.codeModeInteraction.id) &&
    !isAnsweredForUser(part)
      ? [{ part, interaction: part.codeModeInteraction }]
      : [],
  );
  const codeModeQuestions = pendingQuestions.flatMap((part) =>
    part.codeModeInteraction && isRunning && !hiddenInteractions.has(part.codeModeInteraction.id)
      ? [{ part, interaction: part.codeModeInteraction }]
      : [],
  );
  // Native approvals and questions have no deadline and are answered one at a time; native
  // questions wait for the step to finish.
  const nativeApprovals = pendingApprovals.filter(
    (part) => !part.codeModeInteraction && !isAnsweredForUser(part),
  );
  const currentApproval = nativeApprovals[0];
  const currentDashboardPrompt = currentApproval && dashboardPromptOf(currentApproval);
  const currentQuestion =
    currentApproval || isRunning
      ? undefined
      : pendingQuestions.find((part) => !part.codeModeInteraction);
  const isComposerReplaced =
    currentApproval !== undefined ||
    currentQuestion !== undefined ||
    codeModeApprovals.length > 0 ||
    codeModeQuestions.length > 0;
  const revertedCount = pendingRevert ? pendingRevert.messages.length - messages.length : 0;
  // A revert or a pending answer comes first; Retry would resend the reverted or unanswered turn.
  const visibleInterruption =
    interruption &&
    chatId !== undefined &&
    messages.length > 0 &&
    !isRunning &&
    !isStarting &&
    !isComposerReplaced &&
    !pendingRevert
      ? interruption
      : undefined;

  return (
    <div className="relative flex h-full flex-col">
      {isEmpty ? <SessionAmbient /> : null}
      {canExplore && (
        <PlaygroundLauncher
          className="absolute top-3 left-3 z-10"
          onOpen={() => void navigate({ to: "/playground" })}
        />
      )}

      {/* Inside a chat, its Worker and context usage sit in the Panel's top-right corner, under
          the User menu; a New session keeps the Worker in the line under its Composer. Deviation
          from §2 (Session context is fixed after the first message): the built-in agent runs on
          the server and only calls Worker tools, so the owner may still change the Worker (and
          Worker tools in the Tools Dialog) through `chats.setWorker`. */}
      {isEmpty ? null : (
        <div className="relative flex h-11 shrink-0 items-center justify-end gap-1 px-3">
          {latestUsage && maxTokens ? (
            <div className="shrink-0 max-sm:hidden">
              <ContextUsage
                usage={latestUsage.usage}
                maxTokens={maxTokens}
                executions={latestUsage.executions}
              />
            </div>
          ) : null}
          <SessionWorkerControl
            workspaceId={settingsWorkspaceId}
            isOwner={isOwner}
            canManage={canManageChat}
            isSaving={isWorkerBusy}
            selection={workerSelection}
            defaultWorkerTools={workerToolDefaults ?? []}
            onSelectionChange={(selection) => void changeWorker(selection)}
          />
        </div>
      )}

      {isEmpty ? null : (
        <>
          {/* Opened history reaches `useChat` one render later; until then the thread is empty. */}
          {(isWaitingForChat || (persisted && seededChatId !== chatId)) &&
          visiblePendingPrompt === undefined ? (
            <SessionLoading />
          ) : (
            <SendFromUi.Provider
              value={
                canSend && !isComposerReplaced
                  ? (text) => submitTurn({ text, files: [] })
                  : undefined
              }
            >
              <HtmlViewsAllowed.Provider value={workspaceDefaults?.openUiHtmlView === true}>
                <DashboardChat.Provider value={dashboardChat}>
                  <SessionThread
                    messages={messages}
                    status={status}
                    pendingPrompt={visiblePendingPrompt || undefined}
                    showChainOfThought={chainOfThoughtEnabled}
                    forkModels={models}
                    agentName={builtInAgent.name}
                    canRevert={!isRunning && !isRemoteRun && chat !== undefined}
                    onCopy={threadActions.onCopy}
                    onRevert={threadActions.onRevert}
                    onRegenerate={threadActions.onRegenerate}
                    onFork={threadActions.onFork}
                  />
                </DashboardChat.Provider>
              </HtmlViewsAllowed.Provider>
            </SendFromUi.Provider>
          )}
        </>
      )}

      <div
        className={cn(
          "relative mx-auto flex w-full flex-col px-4",
          isEmpty ? "max-w-168 flex-1 justify-center gap-3" : "max-w-190 gap-2 pb-4",
        )}
      >
        {isEmpty ? (
          <h1 className="mb-6 flex justify-center">
            <RadiumWordmark className="h-14 w-auto md:h-16" />
          </h1>
        ) : null}

        {createError ? (
          <Alert variant="destructive">
            <AlertTitle>Unable to start chat</AlertTitle>
            <AlertDescription>
              {createError}
              {keyStatus.state === "locked" ? <EncryptionNotice /> : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {modelsError && !isAcpDraft ? (
          <Alert variant="destructive">
            <AlertTitle>Workspace unavailable</AlertTitle>
            <AlertDescription>
              Model settings for this workspace are no longer available to your account. Switch
              workspaces and try again.
            </AlertDescription>
          </Alert>
        ) : null}

        <AnimatePresence initial={false}>
          {visibleInterruption ? (
            <m.div
              key="interruption"
              variants={variants.reveal}
              initial="hidden"
              animate="visible"
              exit="exit"
            >
              <RunInterruptionCard
                interruption={visibleInterruption}
                canRetry={chat !== undefined && Boolean(selectedModel)}
                shortcutsEnabled={isActive}
                onRetry={continueInterruptedTurn}
                onSwitchModel={() => setIsModelPickerOpen(true)}
              />
            </m.div>
          ) : null}
          {pendingRevert && !isComposerReplaced ? (
            <m.div
              key="revert"
              variants={variants.reveal}
              initial="hidden"
              animate="visible"
              exit="exit"
              className="flex items-center gap-2 rounded-xl border border-border bg-card py-1 pr-1 pl-3 text-xs text-muted-foreground"
            >
              <Undo2Icon className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                Reverted {revertedCount} {revertedCount === 1 ? "message" : "messages"}. Sending
                replaces them.
              </span>
              <Button variant="ghost" size="xs" onClick={restoreRevert}>
                <RotateCcwIcon data-icon="inline-start" />
                Restore
              </Button>
            </m.div>
          ) : null}
        </AnimatePresence>

        {/* The todo tray is the top of the prompt slot: while it is attached (until its exit
            finishes) the slot squares its top corners so the two read as one extended input. A
            pending approval or question takes the Composer's place; the Composer stays mounted
            (hidden) so its draft text, files, and model choice survive the answer. */}
        <div
          data-tray={isTrayAttached ? "attached" : undefined}
          className="group/prompt-slot flex flex-col"
        >
          <AnimatePresence initial={false} onExitComplete={() => setIsTrayAttached(false)}>
            {trayTodos ? <TodoPanel key="todos" items={trayTodos} isRunning={isRunning} /> : null}
          </AnimatePresence>
          <div className="flex flex-col gap-2">
            <AnimatePresence initial={false}>
              {/* Shortcuts go to the first prompt only, so one key never answers several. */}
              {codeModeApprovals.map(({ part, interaction }, index) => (
                <m.div
                  key={`codemode-${interaction.id}`}
                  variants={variants.swap}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                >
                  {interaction.dashboard && chatId ? (
                    <DashboardPermissionPrompt
                      prompt={interaction.dashboard}
                      chatId={chatId}
                      scope={chat?.scope ?? "workspace"}
                      otherReaders={otherReaders}
                      expiresAt={interaction.expiresAt}
                      onAnswer={(answer, canManage) =>
                        answerDashboardPrompt(
                          part,
                          interaction.dashboard!,
                          answer,
                          canManage,
                        ).catch(showAnswerError)
                      }
                    />
                  ) : (
                    <ApprovalPrompt
                      part={part}
                      total={1}
                      shortcutsEnabled={isActive && index === 0}
                      expiresAt={interaction.expiresAt}
                      executionTarget={workerTarget?.executionTarget}
                      onApprovalResponse={(response) => {
                        void answerCodeModeApproval(interaction.id, part, response);
                      }}
                    />
                  )}
                </m.div>
              ))}
              {codeModeQuestions.map(({ part, interaction }, index) => (
                <m.div
                  key={`codemode-${interaction.id}`}
                  variants={variants.swap}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                >
                  <QuestionPrompt
                    part={part}
                    shortcutsEnabled={isActive && codeModeApprovals.length === 0 && index === 0}
                    expiresAt={interaction.expiresAt}
                    onAnswer={(output) => {
                      void respondToCodeMode(interaction.id, {
                        kind: "question",
                        answers: output.answers,
                      });
                    }}
                    onDismiss={() => {
                      void respondToCodeMode(interaction.id, { kind: "question", dismissed: true });
                    }}
                  />
                </m.div>
              ))}
              {currentApproval ? (
                <m.div
                  key="approval"
                  variants={variants.swap}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                >
                  {currentDashboardPrompt && chatId ? (
                    <DashboardPermissionPrompt
                      key={currentApproval.approval.id}
                      prompt={currentDashboardPrompt}
                      chatId={chatId}
                      scope={chat?.scope ?? "workspace"}
                      otherReaders={otherReaders}
                      onAnswer={(answer, canManage) =>
                        answerDashboardPrompt(
                          currentApproval,
                          currentDashboardPrompt,
                          answer,
                          canManage,
                        ).catch(showAnswerError)
                      }
                    />
                  ) : (
                    <ApprovalPrompt
                      part={currentApproval}
                      total={nativeApprovals.length}
                      shortcutsEnabled={isActive}
                      executionTarget={workerTarget?.executionTarget}
                      onApprovalResponse={(response) =>
                        void answerApproval(currentApproval, response)
                      }
                    />
                  )}
                </m.div>
              ) : null}
              {currentQuestion ? (
                <m.div
                  key={`question-${currentQuestion.toolCallId}`}
                  variants={variants.swap}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                >
                  <QuestionPrompt
                    part={currentQuestion}
                    shortcutsEnabled={isActive}
                    onAnswer={(output) => {
                      void addToolOutput({
                        tool: "question",
                        toolCallId: currentQuestion.toolCallId,
                        output,
                      });
                    }}
                    onDismiss={() => {
                      void addToolOutput({
                        tool: "question",
                        toolCallId: currentQuestion.toolCallId,
                        state: "output-error",
                        errorText: QUESTION_DISMISSED_MESSAGE,
                      });
                    }}
                  />
                </m.div>
              ) : null}
            </AnimatePresence>

            <div hidden={isComposerReplaced}>
              <Composer
                ref={composerRef}
                layoutId={`composer-${tabId}`}
                workspace={chatId ? chat?.workspace : settingsWorkspaceId}
                encryptionKey={attachmentKey}
                autoFocus={isEmpty && isActive}
                canSend={canSend}
                isRunning={isRunning || isRemoteRun}
                onSubmit={chatId === undefined ? submitDraft : submitTurn}
                onStop={stopRun}
                commands={
                  agent.protocol === "acp" ? agent.installation?.defaults?.commands : undefined
                }
                attachmentsDisabledReason={
                  isAcpDraft ? "Attachments are not supported by the ACP transport yet." : undefined
                }
                modelControl={
                  isAcpDraft ? (
                    <AcpConfigControls
                      agentId={agent.protocol === "acp" ? agent.agentId : undefined}
                      config={acpDraftConfig}
                      defaults={acpDefaults}
                      disabled={isCreating}
                      isOpen={isModelPickerOpen}
                      onOpenChange={setIsModelPickerOpen}
                      onConfigChange={(configId, value) =>
                        setAcpDraft((draft) => ({
                          ...draft,
                          config: [
                            ...draft.config.filter((option) => option.configId !== configId),
                            { configId, value },
                          ],
                        }))
                      }
                      onModeChange={(modeId) => setAcpDraft((draft) => ({ ...draft, modeId }))}
                    />
                  ) : (
                    <ModelPicker
                      models={models}
                      isLoading={isModelLoading}
                      selectedModel={selectedModel}
                      selectedProvider={selectedProvider}
                      serviceTier={selectedTier}
                      inferenceMode={effectiveMode}
                      reasoningEffort={selectedEffort}
                      reasoningBudget={reasoningBudget}
                      onModelChange={setModelOverride}
                      onProviderChange={setProviderOverride}
                      onServiceTierChange={setServiceTier}
                      onInferenceModeChange={setInferenceMode}
                      onReasoningEffortChange={setReasoningEffort}
                      onReasoningBudgetChange={setReasoningBudget}
                      isOpen={isModelPickerOpen}
                      onOpenChange={setIsModelPickerOpen}
                    />
                  )
                }
                menuItems={
                  <>
                    <ConversationVisibilityMenu
                      scope={chat?.scope ?? draftScope}
                      isDraft={chatId === undefined}
                      allowShared
                      members={chatId ? (keyState?.members ?? []) : sharedMembers}
                      availableMembers={people}
                      onMembersChange={(members) => void changeScope("shared", members)}
                      canChange={
                        chatId === undefined || (chat?.canManageScope === true && !isScopeSaving)
                      }
                      onChange={(scope) => void changeScope(scope)}
                    />
                    {hasResponseFormat ? (
                      <ResponseFormatMenuItem
                        format={responseFormat}
                        canChange={canChangeResponseFormat}
                        onChange={(format) => void changeResponseFormat(format)}
                      />
                    ) : null}
                  </>
                }
                toolbarControls={
                  <>
                    {isAcpDraft ? (
                      <ToolsDialog disabledReason="The agent brings its own tools" />
                    ) : canManageChat ? (
                      <ToolsDialog
                        workspace={settingsWorkspaceId}
                        chatId={chatId}
                        draftTools={choicesAreStale ? null : draftTools}
                        onDraftToolsChange={setDraftTools}
                        worker={
                          isOwner
                            ? {
                                selection: workerSelection,
                                isLocked: isWorkerBusy,
                                onChange: (selection) => void changeWorker(selection),
                              }
                            : undefined
                        }
                      />
                    ) : null}
                    {hasResponseFormat && responseFormat !== workspaceResponseFormat ? (
                      <ResponseFormatChip
                        format={responseFormat}
                        onReset={
                          canChangeResponseFormat
                            ? () => void changeResponseFormat(null)
                            : undefined
                        }
                      />
                    ) : null}
                  </>
                }
                textStore={keyStatus.state === "no-keys" && !chatId ? composerTextStore : undefined}
              />
            </div>
          </div>
        </div>

        {/* Only a New session shows its context under the Composer; a chat's Worker sits in the
            Panel corner and its Project never changes from the Session. */}
        {isEmpty ? (
          <SessionContext
            workspaceId={settingsWorkspaceId}
            isOwner={isOwner}
            canManage={canManageChat}
            isSaving={isWorkerBusy}
            projects={projects}
            project={selectedProject}
            selection={workerSelection}
            defaultWorkerTools={workerToolDefaults ?? []}
            onProjectChange={selectDraftProject}
            agent={agent}
            onSelectionChange={(selection) => void changeWorker(selection)}
            onAgentChange={setAgent}
          />
        ) : null}
      </div>
    </div>
  );
});

/** The dashboard prompt stays open after a failure, so the person can answer again. */
function showAnswerError(error: unknown) {
  toast.error(error instanceof Error ? error.message : "Your answer was not saved.");
}

/** Copies a turn's text; it needs nothing from the Session, so its identity never changes. */
function copyMessageText(message: UIMessage) {
  const text = getMessageText(message);
  if (text) void navigator.clipboard?.writeText(text);
}

/** `files` ids of sealed attachments among `parts`, each once. */
function fileIds(parts: readonly FileUIPart[]): string[] {
  return [...new Set(parts.flatMap((part) => storedFileId(part.url) ?? []))];
}

/**
 * Tab RunState from the chat lifecycle; the one place UI status is derived for a Session. Metadata
 * keeps unopened Tabs' remote runs visible without fetching messages. A turn that stopped short
 * stays `failed` or `cancelled` until the next request, also after a reload.
 */
function sessionRunState(
  status: ChatStatus,
  messages: UIMessage[],
  isStarting: boolean,
  interruption: RunInterruption | undefined,
  activeStream: boolean,
): RunState {
  if (status === "error") return "failed";
  // Code Mode prompts only wait while this Tab's request streams.
  const isLive = status === "streaming" || status === "submitted";
  if (getPendingApprovals(messages).some((part) => !part.codeModeInteraction || isLive)) {
    return "awaiting";
  }
  if (
    getPendingQuestions(messages).some((part) =>
      part.codeModeInteraction ? isLive : status === "ready",
    )
  ) {
    return "awaiting";
  }
  if (status === "streaming") return "streaming";
  if (status === "submitted") return "thinking";
  // A run this Tab did not start (another browser tab, before a reload, or a Tab whose messages
  // are not loaded yet) is visible only through the chat metadata.
  if (activeStream) return "streaming";
  if (isStarting) return "queued";
  if (interruption?.kind === "failed") return "failed";
  if (interruption?.kind === "interrupted" || interruption?.kind === "step_limit") {
    return "cancelled";
  }
  return "idle";
}

/** Cumulative token usage of the latest assistant turn that reported it. */
function findLatestUsage(messages: UIMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const metadata = messages[index]?.metadata;
    const usage = getUsageMetadata(metadata);
    if (usage) {
      const executions =
        typeof metadata === "object" &&
        metadata !== null &&
        "gatewayExecutions" in metadata &&
        Array.isArray(metadata.gatewayExecutions)
          ? metadata.gatewayExecutions
          : undefined;
      return { usage, executions };
    }
  }
  return undefined;
}

/** Queued attachments without a URL cannot be represented as AI SDK file parts. */
function hasFileUrl<T extends { url?: string }>(file: T): file is T & FileUIPart {
  return Boolean(file.url);
}

/** Restores a sealed attachment locally; any download or integrity failure aborts the revert. */
async function toComposerFile(part: FileUIPart, workspaceId: string): Promise<File> {
  const blob = await decryptFileUrl(part.url, workspaceId);
  return new File([blob], part.filename ?? "attachment", { type: part.mediaType });
}
