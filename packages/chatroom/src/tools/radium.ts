import { tool, type ToolSet } from "ai";
import {
  connectorRequest,
  connectors,
  operations,
  type ConnectorRequest,
} from "contracts/gateway/playground";
import type { ConnectorPort } from "platform/trpc/context";
import { z } from "zod";
import {
  dashboardInputs,
  dashboardRequest,
  type DashboardRequest,
  parseDashboardCommand,
} from "../dashboards/requests";
import type { CodeModeInventory, CodeModePrompt } from "./code-mode-runtime";
import { commandArguments, commandFlags } from "./virtual-command";

export function parseCommand(command: string): ConnectorRequest | "list" {
  const [name, operation, ...args] = commandArguments(command);
  if (name !== "radium") throw new Error("Only radium commands are supported.");
  if (operation === "list" && !args.length) return "list";
  const flags = commandFlags(args, ["--model", "--input", "--json"]);
  const json = flags.get("--json");
  if (json !== undefined && flags.has("--input")) throw new Error("Choose --json or --input.");
  const body =
    json === undefined
      ? { input: flags.get("--input") }
      : z.record(z.string(), z.unknown()).parse(JSON.parse(json));
  const model = flags.get("--model");
  if (model && "model" in body) throw new Error("Specify the model once.");
  return connectorRequest.parse({ operation, body: model ? { ...body, model } : body });
}

type Execute = (request: ConnectorRequest | "list", signal?: AbortSignal) => Promise<unknown>;

/** The Dashboards tool set of one turn (`dashboards/turn.ts`). */
export type DashboardCalls = {
  execute: (request: DashboardRequest, signal?: AbortSignal) => Promise<unknown>;
  /** The prompt a call must wait on inside Code Mode, if any. */
  prompt: (request: DashboardRequest) => Promise<CodeModePrompt | undefined>;
};

const CONNECTOR_USAGE = `Run radium list for models, radium embeddings --model ID --input "text", or radium <${operations.join("|")}> --json '<request including model>'. Decisions need state and questions keyed by name with type noul, choice, score or box and instructions. Extractions need state text and fields keyed by name with a type such as text, number, date or list.`;
const DASHBOARD_USAGE = `For dashboard requests, including self-contained demos without MCP, use radium dashboards guide then radium dashboards create --title 'Title' --program '<openui-lang>' to show a Save card, not an inline reply. For existing dashboards use radium dashboards list, radium dashboards get --id ID, or radium dashboards edit --id ID --patch '<changed statements>'. Put programs in single quotes and write an apostrophe inside them as '\\''.`;

/**
 * The virtual Bash command and the Code Mode namespaces over the enabled tool sets: Gateway
 * connectors (`radium`) and Dashboards. Both ways run the same executors; Code Mode passes typed
 * objects directly. The command refuses the commands of a set that is off.
 */
export function radiumTools(sets: { connectors?: Execute; dashboards?: DashboardCalls }) {
  const { connectors: connect, dashboards } = sets;
  const usage = [connect && CONNECTOR_USAGE, dashboards && DASHBOARD_USAGE].filter(Boolean);
  const command = tool({
    description: `Virtual Bash for Radium only. ${usage.join(" ")} No shell or Worker.`,
    inputSchema: z.strictObject({ command: z.string().min(1) }),
    execute: ({ command }, { abortSignal }) => {
      const request = parseDashboardCommand(command);
      if (request) {
        if (!dashboards) throw new Error("Dashboards are off in this chat.");
        return dashboards.execute(request, abortSignal);
      }
      if (!connect) throw new Error("Only radium dashboards commands are available in this chat.");
      return connect(parseCommand(command), abortSignal);
    },
  });

  const namespaces: CodeModeInventory["namespaces"] = {};
  if (connect) namespaces.radium = connectorNamespace(connect);
  if (dashboards) namespaces.dashboards = dashboardNamespace(dashboards);
  return {
    command: command as ToolSet[string],
    /** The dashboard call in a command that must wait for the user, for Code Mode's own calls. */
    commandPrompt: async (input: unknown) => {
      const { command } = z.object({ command: z.string() }).parse(input);
      const request = parseDashboardCommand(command);
      return request ? dashboards?.prompt(request) : undefined;
    },
    namespaces,
  };
}

function connectorNamespace(execute: Execute): CodeModeInventory["namespaces"][string] {
  const namespace: CodeModeInventory["namespaces"][string] = {
    description: "Workspace Gateway connectors. Call list first for available models.",
    tools: {
      list: {
        tool: tool({
          description: "List routable models by operation.",
          inputSchema: z.strictObject({}),
          execute: (_, options) => execute("list", options.abortSignal),
        }) as ToolSet[string],
      },
    },
  };
  for (const operation of operations) {
    const entry = connectors[operation];
    const inputSchema: z.ZodType<ConnectorRequest["body"]> = entry.request;
    namespace.tools[operation] = {
      tool: tool({
        description: `Run Gateway ${entry.label} with a model from radium.list.`,
        inputSchema,
        execute: (body, options) =>
          execute(connectorRequest.parse({ operation, body }), options.abortSignal),
      }) as ToolSet[string],
    };
  }
  return namespace;
}

const DASHBOARD_DESCRIPTIONS = {
  guide: "Rules, components and allowed tools for dashboard programs. Call it before writing one.",
  list: "Saved dashboards this chat may always use, with id and title.",
  get: "Read a draft or a saved dashboard's title and program. May ask the user first.",
  create: "Check a program, run its queries once and show the user a draft they can save.",
  edit: "Change a draft or a saved dashboard by patching named statements. May ask the user first.",
} as const;

function dashboardNamespace(calls: DashboardCalls): CodeModeInventory["namespaces"][string] {
  return {
    description:
      "Saveable dashboard pages, including demos without MCP. Call guide then create, not an inline reply.",
    tools: Object.fromEntries(
      Object.entries(dashboardInputs).map(([operation, inputSchema]) => [
        operation,
        {
          tool: tool({
            description: DASHBOARD_DESCRIPTIONS[operation as keyof typeof dashboardInputs],
            inputSchema: inputSchema as z.ZodType<Record<string, unknown>>,
            execute: (input, options) =>
              calls.execute(dashboardRequest(operation, input), options.abortSignal),
          }) as ToolSet[string],
          interaction: (input: unknown) => calls.prompt(dashboardRequest(operation, input)),
        },
      ]),
    ),
  };
}

/** Caller refreshes authorization and capture policy even for discovery on long-running turns. */
export function scopedConnectors(
  port: ConnectorPort,
  authorize: () => Promise<Parameters<ConnectorPort["run"]>[1]>,
): Execute {
  return async (request, signal) => {
    const scope = await authorize();
    if (request === "list") return port.list(scope.workspaceId);
    const result = await port.run(request, { ...scope, signal });
    return result.body;
  };
}
