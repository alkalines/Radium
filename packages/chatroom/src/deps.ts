import type { ToolApprovalConfiguration, ToolSet } from "ai";
import type { SessionNotificationKind } from "contracts/notifications/contract";
import type {
  SkillReadOperation,
  WorkerSkillResult,
  WorkerApprovalSignature,
  WorkerInstruction,
} from "contracts/worker/tasks";

import type { Auth } from "platform/auth/auth";
import type { ChatRow } from "platform/db/schema/chats";
import type { ChatStreams } from "platform/live/chat-streams";
import type { Blobs } from "platform/ports/blobs";
import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";
import type {
  AcpChatPort,
  CompletionPort,
  ConnectorPort,
  DecisionsExtractionPort,
} from "platform/trpc/context";

import type { ChatWorkspace } from "./chats/access";
import type { CodeModeInteractions } from "./tools/code-mode-runtime";

/**
 * The Worker tools of one turn, as the turn and Code Mode consume them: the model-facing tools,
 * which of them need the user's approval (`streamText` toolApproval), and the approval secret
 * while some tool needs approval. The workers domain builds these; chatroom only assembles them
 * into the turn's tool set.
 */
export type WorkerChatToolsResult = {
  instructionKey?: Uint8Array;
  skills?: SkillSourcePort;
  tools: ToolSet;
  toolApproval: ToolApprovalConfiguration<ToolSet, unknown>;
  approvalSecret?: Uint8Array;
};

/** Bound to one authorized Worker selection, including its receipt audience and execution target. */
export type SkillSourcePort = {
  read(operation: SkillReadOperation): Promise<WorkerSkillResult | undefined>;
};

/**
 * The chat's Worker-provided tools, owned by the workers domain (sealed dispatch to the paired
 * Worker) and injected by the host. Only the workspace owner's turns get Worker tools; the
 * implementation decides usable-directory/transport blocking, as it did inline before extraction.
 */
export type ChatToolsPort = {
  systemSkills?: Readonly<Record<string, string>>;
  connectors?: ConnectorPort;
  buildWorkerTools(
    deps: { db: Database; kv: Kv; bus: Bus },
    scope: {
      chat: ChatRow;
      workspace: ChatWorkspace;
      userId: string;
      /** Approval signatures by tool call id: the request's, plus Code Mode answers as they arrive. */
      approvals: Map<string, WorkerApprovalSignature>;
      onInstructions?: (entries: WorkerInstruction[]) => void;
    },
  ): Promise<WorkerChatToolsResult>;
  /** Turns Code Mode approval answers into the signatures Worker tools present to the Worker. */
  codeModeInteractions(
    base: CodeModeInteractions,
    approvals: Map<string, WorkerApprovalSignature>,
  ): CodeModeInteractions;
};

/**
 * Session-end notification delivery, owned by the notifications domain and injected by the host:
 * creates the notification best-effort and tells the recipient's open Tabs. The turn decides
 * `kind` from how the request ended (see `turn.ts`); delivery never fails the saved turn.
 */
export type NotifyPort = (
  deps: { db: Database; kv: Kv },
  input: { userId: string; workspaceId: string; chatId: string; kind: SessionNotificationKind },
) => Promise<void>;

/** Everything the chatroom HTTP surface needs from its host, created once per process. */
export type ChatroomDeps = {
  auth: Auth;
  db: Database;
  kv: Kv;
  bus: Bus;
  blobs: Blobs;
  secrets: SecretStore;
  chatStreams: ChatStreams;
  /** Internal model creation over the gateway pipeline; see {@link CompletionPort}. */
  completion: CompletionPort;
  /** Internal extraction-model creation over the gateway pipeline; see {@link DecisionsExtractionPort}. */
  decisionsExtraction: DecisionsExtractionPort;
  /** Worker-provided chat tools; see {@link ChatToolsPort}. */
  chatTools: ChatToolsPort;
  /** ACP session reads and binding writes; see {@link AcpChatPort}. */
  acpChat: AcpChatPort;
  /** Session-end notifications; see {@link NotifyPort}. */
  notifySession: NotifyPort;
};
