import type { UIMessage } from "ai";
import {
  type DashboardDraft,
  type DashboardEdit,
  dashboardHandoverAad,
  type DashboardMetadata,
  dashboardMetadataSchema,
  type DashboardPrompt,
  type OpenedDashboard,
  openedDashboardSchema,
} from "contracts/chatroom/dashboards";
import { DASHBOARDS_TOOL_SET_ID } from "contracts/chatroom/tools";
import { and, eq } from "drizzle-orm";
import {
  DASHBOARD_AAD_TABLES,
  fromBase64Url,
  generateEncryptionKeyPair,
  openBox,
  sealBox,
  toBase64Url,
  utf8,
} from "radium-crypto";

import { newId } from "platform/db/id";
import type { ChatRow } from "platform/db/schema/chats";
import { dashboards } from "platform/db/schema/dashboards";
import { lockWorkspace } from "platform/e2ee/policy";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import { authorizeChat, type ChatWorkspace } from "../chats/access";
import type { CodeModePrompt } from "../tools/code-mode-runtime";
import type { DashboardCalls } from "../tools/radium";
import { loadEffectiveSelection } from "../tools/selection";
import { announceDashboardChange, dashboardAudience, lockDashboard } from "./access";
import { dashboardGuide } from "./guide";
import { currentDashboardKey } from "./keys";
import {
  alwaysAllowedDashboards,
  type DashboardPermission,
  dashboardPermission,
} from "./permissions";
import {
  dashboardProgramErrors,
  type DashboardTool,
  patchProgram,
  programSources,
  trialErrors,
} from "./program";
import type { DashboardRequest } from "./requests";
import { appendRevision } from "./revisions";

const REFUSALS: Record<Exclude<DashboardPermission["state"], "allowed">, string> = {
  missing: "Dashboard not found.",
  off: "This dashboard is turned off.",
  locked: "This dashboard is locked against agents. Only a person who manages it can unlock it.",
  denied: "The user did not allow this dashboard for this reply. Do not try it again.",
  ask: "The user has not allowed this dashboard.",
};

/** What a turn hands to its Dashboards tool set. */
export type DashboardTurnInput = {
  /** The assistant message this turn writes; unchanged when a paused reply continues. */
  replyId: string;
  messages: UIMessage[];
  /** Saved dashboards the sender's browser opened for this turn; used only with permission. */
  opened: OpenedDashboard[];
  htmlView: boolean;
};

export type DashboardTurn = DashboardCalls & {
  /** The prompt a virtual command must pause the reply for, if any. */
  approval: (request: DashboardRequest) => Promise<DashboardPrompt | undefined>;
  /** Reply metadata that changed since the last call; empty when nothing did. */
  metadata: () => DashboardMetadata;
};

function dashboardMetadata(message: UIMessage | undefined): DashboardMetadata {
  return dashboardMetadataSchema.safeParse(message?.metadata).data ?? {};
}

/** Replaces the entry `same` finds, or adds one. */
function upsert<T>(entries: T[], entry: T, same: (other: T) => boolean): void {
  const index = entries.findIndex(same);
  if (index < 0) entries.push(entry);
  else entries[index] = entry;
}

/**
 * The Dashboards tool set of one turn: `guide`, `list`, `get`, `create` and `edit`, shared by Code
 * Mode and the virtual command. The model only ever writes drafts, kept in the reply's metadata,
 * and new revisions of dashboards the sender manages and allowed here. Permission, lock and
 * on/off are read from the database again on every call, because a turn can be long.
 */
export function dashboardTurn(
  deps: { db: Database; kv: Kv },
  scope: { chat: ChatRow; workspace: ChatWorkspace; userId: string },
  input: DashboardTurnInput,
  /** The turn's MCP tools; read per call because servers connect after this is created. */
  tools: () => readonly DashboardTool[],
): DashboardTurn {
  const { db, kv } = deps;
  const { chat, workspace, userId } = scope;
  const turn = { chatId: chat.id, userId, replyId: input.replyId };

  /** Drafts of the whole chat by id; a later reply's version of a draft wins. */
  const drafts = new Map<string, DashboardDraft>();
  for (const message of input.messages) {
    if (message.role !== "assistant") continue;
    for (const draft of dashboardMetadata(message).dashboardDrafts ?? [])
      drafts.set(draft.id, draft);
  }
  const tail = input.messages.at(-1);
  const continued = dashboardMetadata(tail?.id === input.replyId ? tail : undefined);
  const replyDrafts = [...(continued.dashboardDrafts ?? [])];
  const replyEdits: DashboardEdit[] = [...(continued.dashboardEdits ?? [])];
  let changed = false;

  const opened = new Map(input.opened.map((dashboard) => [dashboard.id, dashboard]));
  /** The prompt open for a dashboard; parallel calls on it wait for that one answer. */
  const prompting = new Map<string, Promise<void>>();
  /** Edits run one after another, so each starts from the revision the previous one wrote. */
  let lastEdit: Promise<unknown> = Promise.resolve();

  /** Access and the tool set can change while the reply runs. */
  async function requireToolSet() {
    const access = await authorizeChat(db, chat.id, userId);
    if (access?.workspace.id !== workspace.id) throw new Error("Chat unavailable.");
    const { selection } = await loadEffectiveSelection(db, access.chat, workspace.id);
    if (!selection.builtinToolSets.includes(DASHBOARDS_TOOL_SET_ID)) {
      throw new Error("Dashboards are off in this chat.");
    }
  }

  /** A draft the sender has since saved is that dashboard, and follows its rules. */
  async function resolve(id: string): Promise<{ draft: DashboardDraft } | { dashboard: string }> {
    const draft = drafts.get(id);
    if (!draft) return { dashboard: id };
    const [saved] = await db
      .select({ id: dashboards.id })
      .from(dashboards)
      .where(and(eq(dashboards.draftId, id), eq(dashboards.userId, userId)));
    return saved ? { dashboard: saved.id } : { draft };
  }

  /** The dashboard a call must ask about, `undefined` when it may run or is refused outright. */
  async function needsAnswer(request: DashboardRequest): Promise<DashboardPrompt | undefined> {
    if (request.operation !== "get" && request.operation !== "edit") return undefined;
    const target = await resolve(request.id);
    if ("draft" in target) return undefined;
    const permission = await dashboardPermission(db, target.dashboard, turn);
    if (permission.state !== "ask") return undefined;
    return {
      dashboard: target.dashboard,
      action: request.operation === "get" ? "read" : "change",
    };
  }

  async function requireAllowed(id: string) {
    const permission = await dashboardPermission(db, id, turn);
    if (permission.state !== "allowed") throw new Error(REFUSALS[permission.state]);
    const content = opened.get(id);
    if (!content) {
      throw new Error(
        "The dashboard could not be opened for this reply. Ask the user to send the message again from an unlocked device.",
      );
    }
    return content;
  }

  async function checkProgram(program: string, signal?: AbortSignal) {
    const available = tools();
    const errors = dashboardProgramErrors(program, { htmlView: input.htmlView, tools: available });
    const problems = errors.length ? errors : await trialErrors(program, available, signal);
    if (problems.length) {
      throw new Error(
        `Nothing was saved. Fix these problems and call again:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
      );
    }
  }

  function keepDraft(draft: DashboardDraft) {
    drafts.set(draft.id, draft);
    upsert(replyDrafts, draft, (other) => other.id === draft.id);
    changed = true;
    return {
      id: draft.id,
      title: draft.title,
      saved: false,
      note: "This is an unsaved draft. The user sees a card with a Save button; only they can save it.",
    };
  }

  async function saveEdit(from: OpenedDashboard, title: string, program: string) {
    const revision = await db.transaction(async (tx) => {
      const locked = await lockWorkspace(tx, workspace.id);
      const dashboard = await lockDashboard(tx, from.id);
      // Checked again under the lock: the trial queries may have taken a while.
      const permission = await dashboardPermission(tx, from.id, turn);
      if (permission.state !== "allowed") throw new Error(REFUSALS[permission.state]);
      const key = await currentDashboardKey(tx, dashboard, locked, from.recipientKey);
      if (!key) {
        throw new Error(
          "The dashboard's encryption key changed. Ask the user to send the message again.",
        );
      }
      const next = from.revision + 1;
      const seal = (field: "title" | "program", text: string) =>
        sealBox({
          recipientPublicKey: key.publicKey,
          plaintext: utf8(text),
          pad: field === "title" ? "short" : "content",
          aad: {
            table: DASHBOARD_AAD_TABLES.revisions,
            workspace: workspace.id,
            parent: dashboard.e2eeId,
            record: String(next),
            field,
          },
        });
      return appendRevision(tx, dashboard, {
        base: from.revision,
        content: {
          epoch: key.epoch,
          title: await seal("title", title),
          program: await seal("program", program),
        },
        action: "edit",
        userId,
        chatId: chat.id,
      });
    });
    opened.set(from.id, { ...from, revision, title, program });
    upsert(
      replyEdits,
      { dashboard: from.id, title, revision },
      (other) => other.dashboard === from.id,
    );
    changed = true;
    const access = await dashboardPermission(db, from.id, turn);
    if (access.state === "allowed") {
      await announceDashboardChange(
        kv,
        await dashboardAudience(db, access.dashboard, access.workspace),
        access.dashboard,
      );
    }
    return { id: from.id, title, revision, saved: true };
  }

  async function edit(
    request: Extract<DashboardRequest, { operation: "edit" }>,
    signal?: AbortSignal,
  ) {
    const target = await resolve(request.id);
    const from = "draft" in target ? target.draft : await requireAllowed(target.dashboard);
    const title = request.title ?? from.title;
    const program = patchProgram(from.program, request.patch);
    await checkProgram(program, signal);
    if ("draft" in target) {
      return keepDraft({ id: from.id, title, program, sources: programSources(program) });
    }
    return saveEdit(await requireAllowed(target.dashboard), title, program);
  }

  async function execute(request: DashboardRequest, signal?: AbortSignal): Promise<unknown> {
    await requireToolSet();
    switch (request.operation) {
      case "guide":
        return dashboardGuide({ htmlView: input.htmlView, tools: tools() });
      case "list": {
        const allowed = await alwaysAllowedDashboards(db, { id: chat.id, workspace }, userId);
        return allowed.map(({ id }) => ({ id, title: opened.get(id)?.title ?? null }));
      }
      case "get": {
        const target = await resolve(request.id);
        if ("draft" in target) {
          const { id, title, program } = target.draft;
          return { id, title, program, saved: false };
        }
        const { id, title, program, revision } = await requireAllowed(target.dashboard);
        return { id, title, program, revision, saved: true };
      }
      case "create": {
        const { title, program } = request;
        await checkProgram(program, signal);
        return keepDraft({ id: newId(), title, program, sources: programSources(program) });
      }
      case "edit": {
        const run = lastEdit.then(
          () => edit(request, signal),
          () => edit(request, signal),
        );
        lastEdit = run;
        return run;
      }
    }
  }

  /**
   * The Code Mode prompt of a call. The browser answers with the program sealed to a key made for
   * this prompt, whose private half never leaves this closure, so Valkey only relays a box.
   */
  async function prompt(request: DashboardRequest): Promise<CodeModePrompt | undefined> {
    for (;;) {
      const question = await needsAnswer(request);
      if (!question) return undefined;
      const { dashboard } = question;
      const other = prompting.get(dashboard);
      if (other) {
        await other;
        continue;
      }
      const over = Promise.withResolvers<void>();
      prompting.set(dashboard, over.promise);
      const { seed, publicKey } = await generateEncryptionKeyPair();
      return {
        kind: "dashboard",
        details: { dashboard: { ...question, publicKey: toBase64Url(publicKey) } },
        async accept(response) {
          if (response.kind !== "dashboard" || !response.allowed) return false;
          const plaintext = await openBox({
            seed,
            box: fromBase64Url(response.sealed),
            pad: "content",
            aad: dashboardHandoverAad({ workspace: workspace.id, chatId: chat.id, dashboard }),
          });
          const content = openedDashboardSchema.parse(
            JSON.parse(new TextDecoder().decode(plaintext)),
          );
          if (content.id !== dashboard) return false;
          opened.set(dashboard, content);
          return true;
        },
        done() {
          seed.fill(0);
          prompting.delete(dashboard);
          over.resolve();
        },
      };
    }
  }

  return {
    execute,
    prompt,
    approval: needsAnswer,
    metadata() {
      if (!changed) return {};
      changed = false;
      return {
        ...(replyDrafts.length ? { dashboardDrafts: [...replyDrafts] } : {}),
        ...(replyEdits.length ? { dashboardEdits: [...replyEdits] } : {}),
      };
    },
  };
}
