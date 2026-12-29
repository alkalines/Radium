import { createMCPClient } from "@ai-sdk/mcp";
import { webSearch } from "@exalabs/ai-sdk";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import {
  CODE_MODE_TOOL_NAME,
  CODE_MODE_TOOL_SET_ID,
  DASHBOARDS_TOOL_SET_ID,
  QUESTION_TOOL_ID,
  RADIUM_COMMAND_TOOL_ID,
  RADIUM_TOOL_SET_ID,
  SKILLS_TOOL_SET_ID,
  toolNamePrefix,
  uniqueToolName,
} from "contracts/chatroom/tools";
import type { WorkerApprovalSignature } from "contracts/worker/tasks";
import { sql } from "drizzle-orm";

import { authorizeChat, type ChatWorkspace } from "../chats/access";
import { TurnInstructions } from "../chats/instructions";
import {
  discoverSkills,
  offeredSystemSkills,
  skillStates,
  loadSkill,
  skillDisabled,
  type SkillCatalog,
} from "../chats/skills";
import { loadEffectiveSelection } from "./selection";
import { loadWorkspaceAccess } from "platform/workspaces/access";
import { chatCaptureContext } from "../chats/titles";
import { radiumTools, scopedConnectors } from "./radium";
import type { ChatRow } from "platform/db/schema/chats";
import { workspaceProviders } from "gateway/db/schema/gateway";
import { logger } from "platform/logging/server";
import type { Bus } from "platform/ports/bus";
import type { Kv } from "platform/ports/kv";
import type { Database } from "platform/ports/types";
import type { SecretStore } from "platform/secrets/store";

import type { ChatToolsPort, WorkerChatToolsResult } from "../deps";
import { dashboardServerNames, dashboardServerTools } from "../dashboards/servers";
import type { DashboardTool } from "../dashboards/program";
import { type DashboardRequest, parseDashboardCommand } from "../dashboards/requests";
import { type DashboardTurn, dashboardTurn, type DashboardTurnInput } from "../dashboards/turn";
import { type CodeModeInventory, type CodeModeTool, createCodeMode } from "./code-mode-runtime";
import { closeInteraction, interactionResponse, openInteraction } from "./interactions";
import { resolveChatTools } from "./resolve";
import { buildSessionTools } from "./session-tools";

/**
 * Exa's `userLocation` is a two-letter ISO country code.
 * @todo A fixed placeholder until the user's location is stored on the account.
 */
const MOCK_USER_COUNTRY = "US";

/** The tools of one chat turn and the teardown of the connections behind them. */
export type ChatTools = {
  instructions: TurnInstructions;
  catalog?: SkillCatalog;
  tools: ToolSet;
  /** Idempotent: closes every MCP connection. Call once the stream finishes or errors. */
  close: () => Promise<void>;
  /** The Code Mode catalog for the system prompt; absent when Code Mode is off or empty. */
  codeModeInstructions?: string;
  /** Tools that need the user's approval (Worker writes and Bash), for `streamText`. */
  toolApproval: WorkerChatToolsResult["toolApproval"];
  /** `experimental_toolApprovalSecret` while some tool needs approval. */
  approvalSecret?: Uint8Array;
  /** The Dashboards tool set while it is on, for the reply's metadata. */
  dashboards?: DashboardTurn;
};

/**
 * Whether `model` accepts tool definitions in the workspace, per the provider catalogue's
 * `supported_parameters`. A pinned `provider` checks only that provider; otherwise any enabled
 * provider offering the model counts. Unknown models and providers report `false`.
 */
export async function modelSupportsTools(
  db: Database,
  workspaceId: string,
  model: { slug: string; provider?: string },
): Promise<boolean> {
  const [row] = await db
    .select({ one: sql`1` })
    .from(workspaceProviders)
    .where(
      sql`${workspaceProviders.workspaceId} = ${workspaceId}
        and ${workspaceProviders.enabled}
        and ${workspaceProviders.deletedAt} is null
        and (${model.provider ?? null}::text is null or ${workspaceProviders.slug} = ${model.provider ?? null}::text)
        and jsonb_path_exists(
          ${workspaceProviders.snapshot}->'models',
          '$[*] ? (@.model == $slug && exists(@.supported_parameters[*] ? (@ == "tools")))',
          jsonb_build_object('slug', ${model.slug}::text)
        )`,
    )
    .limit(1);
  return row !== undefined;
}

/** Re-check access on each invocation, including discovery after a long Code Mode pause. */
function turnConnectors(
  db: Database,
  connectors: ChatToolsPort["connectors"],
  enabled: readonly string[],
  input: { chat: ChatRow; workspace: ChatWorkspace; userId: string },
) {
  if (!connectors || !enabled.includes(RADIUM_TOOL_SET_ID)) return;
  const { chat, workspace, userId } = input;
  return scopedConnectors(connectors, async () => {
    const access = await authorizeChat(db, chat.id, userId);
    if (access?.workspace.id !== workspace.id) throw new Error("Chat unavailable.");
    const current = await loadWorkspaceAccess(db, { workspace: workspace.id, userId });
    if (!current) throw new Error("Workspace unavailable.");
    return {
      workspaceId: current.id,
      chat: { chatId: chat.id, userId },
      capture: chatCaptureContext(current, userId),
    };
  });
}

/**
 * Pauses the reply only for a dashboard command that needs the user's answer. The request's reason
 * names the dashboard as the server resolved it. The answer itself grants nothing: the command
 * checks the stored permission again when it runs.
 */
function radiumApproval(dashboards: DashboardTurn | undefined): ChatTools["toolApproval"] {
  if (!dashboards) return {};
  return {
    async [RADIUM_COMMAND_TOOL_ID](input: unknown) {
      let request: DashboardRequest | null;
      try {
        request = parseDashboardCommand(z.object({ command: z.string() }).parse(input).command);
      } catch {
        // The command itself reports what is wrong with it.
        return undefined;
      }
      const prompt = request && (await dashboards.approval(request));
      return prompt ? { type: "user-approval", reason: JSON.stringify(prompt) } : undefined;
    },
  };
}

/**
 * Resolves and connects the tools enabled for a chat turn.
 *
 * Each enabled MCP server is connected over Streamable HTTP with its bearer header (decrypted by
 * `resolveChatTools`, never sent to the client). A failing server is skipped, not fatal. With Code
 * Mode on, a server in Code Mode (the default) contributes its tools only to `execute`, as
 * namespace `tools.<server prefix>`; a server switched out of Code Mode, or every server while
 * Code Mode is off, contributes direct tools named `<server prefix>_<tool>`.
 *
 * Web Search contributes the Exa tool when enabled and the workspace has an Exa key. The default-on
 * session sets (`question`, `todo_write`) are registered only when the model lists `tools` in its
 * `supported_parameters`; they come first, so colliding MCP names get a numeric suffix. The chat's
 * Worker tools (`src/workers/chat-tools.ts`) follow, for the workspace owner's turns only; Edit,
 * Create and Bash need the user's approval (`toolApproval`), also inside Code Mode.
 *
 * `execute` is added last when the Code Mode set is enabled and the model supports tools: every
 * direct tool except direct MCP tools (such a server may itself run code, so Code Mode never nests
 * it) is callable inside it under the same name, plus the Code Mode MCP namespaces. Its catalog is
 * returned as `codeModeInstructions`, or folded into the tool description when the request sends
 * no system prompt. If Code Mode cannot be built, its MCP servers contribute direct tools instead.
 *
 * The Radium and Dashboards sets share the virtual `radium_bash` command and add one Code Mode
 * namespace each (`tools.radium`, `tools.dashboards`). Dashboard programs may call the tools of
 * this turn's MCP servers, never Worker tools.
 *
 * @todo OAuth / OAuth 2.1 servers: supply an `OAuthClientProvider` via the transport's
 *   `authProvider` instead of a static bearer header.
 */
export async function buildChatTools(
  deps: {
    db: Database;
    kv: Kv;
    bus: Bus;
    secrets: SecretStore;
    /** Worker-provided tools, owned by the workers domain behind {@link ChatToolsPort}. */
    chatTools: ChatToolsPort;
  },
  input: {
    chat: ChatRow;
    workspace: ChatWorkspace;
    userId: string;
    model: { slug: string; provider?: string };
    /** The request sends a system prompt, so the Code Mode catalog goes there. */
    systemPrompt: boolean;
    /** The request's Worker approval signatures by tool call id (`workerApprovalsSchema`). */
    approvals: Map<string, WorkerApprovalSignature>;
    /** What the Dashboards tool set works on, used only while it is enabled. */
    dashboards: DashboardTurnInput;
  },
): Promise<ChatTools> {
  const { db, kv, secrets } = deps;
  const { chat, workspace, userId } = input;

  const [config, modelSupportsToolCalls] = await Promise.all([
    resolveChatTools(db, secrets, chat, workspace),
    modelSupportsTools(db, workspace.id, input.model),
  ]);

  const clients: Awaited<ReturnType<typeof createMCPClient>>[] = [];
  // MCP tools are typed with `unknown` inputs; collect them loosely and cast to `ToolSet` once at
  // the boundary to avoid the invariance friction.
  const enabled = modelSupportsToolCalls ? config.builtinToolSets : [];
  const tools: Record<string, ToolSet[string]> = { ...buildSessionTools(enabled) };
  const codeModeEnabled = enabled.includes(CODE_MODE_TOOL_SET_ID);
  const directMcpTools = new Set<string>();
  /** Filled as the MCP servers connect below; the executor reads it when a call runs. */
  const dashboardTools: DashboardTool[] = [];
  const dashboards = enabled.includes(DASHBOARDS_TOOL_SET_ID)
    ? dashboardTurn({ db, kv }, { chat, workspace, userId }, input.dashboards, () => dashboardTools)
    : undefined;
  const connectors = turnConnectors(db, deps.chatTools.connectors, enabled, input);
  const radium = connectors || dashboards ? radiumTools({ connectors, dashboards }) : undefined;
  if (radium) tools[RADIUM_COMMAND_TOOL_ID] = radium.command;
  const codeModeServers: Array<{ prefix: string; name: string; tools: Record<string, unknown> }> =
    [];
  const addDirectMcpTools = (prefix: string, serverTools: Record<string, unknown>) => {
    for (const [name, definition] of Object.entries(serverTools)) {
      const toolName = uniqueToolName(tools, `${prefix}_${name}`);
      tools[toolName] = definition as ToolSet[string];
      directMcpTools.add(toolName);
    }
  };

  // Worker tools come before Web Search and the MCP servers, so colliding MCP names get a suffix.
  const worker = await deps.chatTools.buildWorkerTools(
    { db, kv, bus: deps.bus },
    {
      chat,
      workspace,
      userId,
      approvals: input.approvals,
      onInstructions: (entries) => instructions.collect(entries),
    },
  );
  Object.assign(tools, worker.tools);
  const instructions = new TurnInstructions(
    workspace.id,
    chat.id,
    workspace.ownerId === userId ? worker.instructionKey : undefined,
  );
  const skillsEnabled = enabled.includes(SKILLS_TOOL_SET_ID);
  const assets = offeredSystemSkills(deps.chatTools.systemSkills ?? {}, enabled);
  const source = workspace.ownerId === userId ? worker.skills : undefined;
  const catalog = await discoverSkills({
    source,
    assets,
    enabled: skillsEnabled,
    workerId: chat.workerId,
    states: skillsEnabled ? await skillStates(db, workspace.id) : [],
  });
  if (skillsEnabled) {
    tools.load_skill = tool({
      description:
        "Load an available skill by name. Pass resource only to read one listed file. Allowed tools are advisory and do not grant permission.",
      inputSchema: z.strictObject({
        name: z.string().max(64),
        resource: z.string().max(4096).optional(),
      }),
      execute: (request) =>
        loadSkill(request, {
          catalog,
          source,
          assets,
          async authorized(skill) {
            const access = await authorizeChat(db, chat.id, userId);
            if (access?.workspace.id !== workspace.id) return false;
            if (skill.scope !== "system" && access.workspace.ownerId !== userId) return false;
            const { selection } = await loadEffectiveSelection(db, access.chat, workspace.id);
            if (!selection.builtinToolSets.includes(SKILLS_TOOL_SET_ID)) return false;
            if (skill.scope === "system") {
              const offered = offeredSystemSkills(assets, selection.builtinToolSets);
              if (!Object.hasOwn(offered, skill.name)) return false;
            }
            return !skillDisabled(skill, await skillStates(db, workspace.id), chat.workerId);
          },
        }),
    });
  }

  if (config.exaApiKey !== null) {
    tools.web_search = webSearch({
      apiKey: config.exaApiKey,
      userLocation: MOCK_USER_COUNTRY,
    }) as ToolSet[string];
  }

  const serverNames = dashboards
    ? await dashboardServerNames(db, workspace.id)
    : new Map<string, string>();
  for (const server of config.mcpServers) {
    try {
      const client = await createMCPClient({
        transport: { type: "http", url: server.url, headers: server.headers },
      });
      // Registered before loading tools so `close` still closes it if tool loading fails.
      clients.push(client);

      const serverTools = await client.tools();
      const dashboardServer = dashboards && serverNames.get(server.id);
      if (dashboardServer) {
        dashboardTools.push(...(await dashboardServerTools(client, dashboardServer, serverTools)));
      }
      const prefix = toolNamePrefix(server.name);
      if (server.codeMode && codeModeEnabled) {
        codeModeServers.push({ prefix, name: server.name, tools: serverTools });
        continue;
      }
      addDirectMcpTools(prefix, serverTools);
    } catch {
      logger.error("chat.mcp_server_failed");
    }
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.all(
      clients.map((client) => client.close().catch(() => logger.error("chat.mcp_close_failed"))),
    );
  };

  let codeModeInstructions: string | undefined;
  if (codeModeEnabled) {
    // Inner calls keep the approvals of their direct counterparts; the user answers them
    // in-stream through Code Mode prompts instead of the SDK approval round trip.
    const approvalTools = new Set(Object.keys(worker.toolApproval));
    const directTools: CodeModeInventory["tools"] = {};
    for (const [name, definition] of Object.entries(tools)) {
      if (directMcpTools.has(name)) continue;
      let interaction: CodeModeTool["interaction"];
      if (name === QUESTION_TOOL_ID) interaction = "question";
      else if (approvalTools.has(name)) interaction = "approval";
      else if (name === RADIUM_COMMAND_TOOL_ID) interaction = radium?.commandPrompt;
      directTools[name] = { tool: definition, ...(interaction ? { interaction } : {}) };
    }
    // Namespaces share the `tools.*` root with the final direct tool names.
    const namespaces: CodeModeInventory["namespaces"] = {};
    Object.assign(namespaces, radium?.namespaces);
    for (const server of codeModeServers) {
      namespaces[uniqueToolName({ ...directTools, ...namespaces }, server.prefix)] = {
        description: `Tools of the "${server.name}" MCP server.`,
        tools: Object.fromEntries(
          Object.entries(server.tools).map(([name, definition]) => [
            name,
            { tool: definition as ToolSet[string], mcp: true },
          ]),
        ),
      };
    }

    try {
      const codeMode = await createCodeMode({
        inventory: { tools: directTools, namespaces },
        catalogInDescription: !input.systemPrompt,
        // Inner approvals reach the Worker as user signatures keyed by the inner call id.
        interactions: deps.chatTools.codeModeInteractions(
          {
            open: (kind) => openInteraction(kv, { chatId: chat.id, userId, kind }),
            response: (id) => interactionResponse(kv, id),
            close: (id) => closeInteraction(kv, id),
          },
          input.approvals,
        ),
      });
      if (codeMode) {
        tools[CODE_MODE_TOOL_NAME] = codeMode.tool;
        codeModeInstructions = codeMode.instructions;
      }
    } catch {
      // Like a failing MCP server, a tool whose schema Code Mode cannot render must not fail the
      // request: the direct tools still work, and Code Mode servers fall back to direct tools.
      logger.error("chat.code_mode_unavailable");
      for (const server of codeModeServers) addDirectMcpTools(server.prefix, server.tools);
    }
  }

  return {
    tools: tools as ToolSet,
    close,
    catalog,
    instructions,
    codeModeInstructions,
    toolApproval: { ...worker.toolApproval, ...radiumApproval(dashboards) },
    dashboards,
    approvalSecret: worker.approvalSecret,
  };
}
