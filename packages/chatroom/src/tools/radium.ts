import { tool, type ToolSet } from "ai";
import {
  connectorRequest,
  connectors,
  operations,
  type ConnectorRequest,
} from "contracts/gateway/playground";
import type { ConnectorPort } from "platform/trpc/context";
import { z } from "zod";
import type { CodeModeInventory } from "./code-mode-runtime";

/** Accept only literal arguments. No shell, expansion, redirection or command chaining. */
function argumentsOf(command: string) {
  const words: string[] = [];
  const token = /(?:'[^']*'(?:\\''[^']*')*|"(?:[^"\\$`]|\\.)*"|[\w./:@+-]+)/y;
  const text = command.trim();
  for (let i = 0; i < text.length;) {
    token.lastIndex = i;
    const word = token.exec(text)?.[0];
    if (!word) throw new Error("Expected a literal radium command.");
    i += word.length;
    if (i < text.length && !/[ \t]/.test(text.charAt(i)))
      throw new Error("Expected a space between arguments.");
    while (i < text.length && /[ \t]/.test(text.charAt(i))) i++;
    if (word.startsWith("'")) words.push(word.slice(1, -1).replaceAll("'\\''", "'"));
    else if (word.startsWith('"')) words.push(z.string().parse(JSON.parse(word)));
    else words.push(word);
  }
  return words;
}

export function parseCommand(command: string): ConnectorRequest | "list" {
  const [name, operation, ...args] = argumentsOf(command);
  if (name !== "radium") throw new Error("Only radium commands are supported.");
  if (operation === "list" && !args.length) return "list";
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (
      !key ||
      !["--model", "--input", "--json"].includes(key) ||
      flags.has(key) ||
      value === undefined
    )
      throw new Error("Invalid radium arguments.");
    flags.set(key, value);
  }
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

/** One executor for virtual Bash and Code Mode. The latter receives typed objects directly. */
export function radiumTools(execute: Execute) {
  const command = tool({
    description: `Virtual Bash for Gateway only. Run radium list for models, radium embeddings --model ID --input "text", or radium <${operations.join("|")}> --json '<request including model>'. Decisions need state and questions keyed by name with type noul, choice, score or box and instructions. Extractions need state text and fields keyed by name with a type such as text, number, date or list. No shell or Worker.`,
    inputSchema: z.strictObject({ command: z.string().min(1) }),
    execute: ({ command }, { abortSignal }) => execute(parseCommand(command), abortSignal),
  });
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
  return { command: command as ToolSet[string], namespace };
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
