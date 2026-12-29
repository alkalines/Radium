import { setImmediate as nextLoopTurn } from "node:timers/promises";
import {
  createQueryManager,
  type EvaluationContext,
  extractToolResult,
  McpToolError,
  mergeStatements,
  split,
  tokenize,
} from "@openuidev/lang-core";

import { mcpCallResultSchema } from "../tools/code-mode-runtime";
import { functions } from "../tools/openui-functions.generated";
import schema from "../tools/openui-intelligent-schema.json";
import { openUiParser } from "../tools/openui-repair";
import { OPENUI_VERSION, validateOpenUi } from "../tools/openui-validation";

/** One MCP tool as dashboards call it. */
export type DashboardTool = {
  /** `server.tool`, as programs name it. */
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /** The server marks it read-only, so queries may use it. */
  readOnly: boolean;
  /** Resolves the MCP result; {@link toolData} turns it into the value a program reads. */
  call: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
};

/** Longest one trial query may take. */
const TRIAL_TIMEOUT_MS = 30_000;

/** The validator already reports these, in the same words for every caller. */
const VALIDATED = ["unknown-component", "unknown-function", "inline-reserved"];

/** Every reason a dashboard program would not render with `tools`; empty when it does. */
export function dashboardProgramErrors(
  program: string,
  options: { htmlView: boolean; tools: readonly DashboardTool[] },
): string[] {
  const safe = validateOpenUi(program, {
    version: OPENUI_VERSION,
    htmlView: options.htmlView,
    dashboard: new Map(options.tools.map((tool) => [tool.name, tool])),
  });
  const problems = safe.ok ? [] : [...safe.errors];
  if (program.includes("]]>openui:"))
    problems.push("Write plain statements without section markers.");
  const { root, rootExpression, meta } = openUiParser.parse(program);
  for (const { code, component, message, severity, statementId } of meta.errors) {
    if (severity === "warning" || VALIDATED.includes(code)) continue;
    problems.push(`${statementId ? `${statementId}: ` : ""}${component}: ${message}`);
  }
  if (!problems.length && !root && !rootExpression) problems.push("Declare root = Component(...).");
  return problems;
}

/**
 * Applies an edit: statements replace those of the same name, new names are added, `name = null`
 * deletes, and whatever `root` no longer reaches is dropped. `mergeStatements` silently ignores
 * text it cannot read, so a malformed or empty patch is refused here instead of saving no change.
 */
export function patchProgram(program: string, patch: string): string {
  let end = 0;
  let statements = 0;
  for (const statement of split(tokenize(patch))) {
    if (patch.slice(end, statement.start).trim() || !statement.tokens.length) break;
    statements++;
    end = statement.end ?? patch.length;
  }
  if (!statements || patch.slice(end).trim()) {
    throw new Error(
      "The patch must contain only the changed statements, one name = expression per line, without a code fence.",
    );
  }
  const merged = mergeStatements(program, patch, "root");
  if (merged === program) throw new Error("The patch changes nothing.");
  return merged;
}

/** The value a program reads from an MCP result, exactly as the page gets it. Error results throw. */
export function toolData(result: unknown): unknown {
  const parsed = mcpCallResultSchema.safeParse(result);
  return parsed.success ? extractToolResult(parsed.data) : result;
}

/** What a failed tool call may tell the model or viewer. */
export function toolFailure(error: unknown): string {
  if (error instanceof McpToolError) return error.toolErrorText;
  if (error instanceof Error && error.name === "TimeoutError") return "The tool took too long.";
  return error instanceof Error && error.message ? error.message : "The tool call failed.";
}

/** The `server.tool` names a program's queries and mutations call, in order. */
export function programSources(program: string): string[] {
  const { queryStatements, mutationStatements } = openUiParser.parse(program);
  const names = [...queryStatements, ...mutationStatements].flatMap(({ toolAST }) =>
    toolAST?.k === "Str" ? [toolAST.v] : [],
  );
  return [...new Set(names)];
}

const signatures: Record<string, object> = schema.functions;
/** The library's own `@` functions, so arguments like `@AddDays(@Today(), -7)` evaluate here. */
const libraryFunctions = Object.fromEntries(
  functions.map((entry) => [entry.name, { ...signatures[entry.name], fn: entry.fn }]),
) as EvaluationContext["functions"];

/**
 * Runs every query of a valid program once with its filters' default values, through the same
 * query runtime the page uses, so a query that reads another's result runs after it. Resolves the
 * failures; results are discarded.
 */
export async function trialErrors(
  program: string,
  tools: readonly DashboardTool[],
  signal?: AbortSignal,
): Promise<string[]> {
  const { queryStatements, stateDeclarations } = openUiParser.parse(program);
  if (!queryStatements.length) return [];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const failures = new Set<string>();
  const running = new Set<Promise<unknown>>();

  const manager = createQueryManager({
    callTool(name, args) {
      const timeout = AbortSignal.timeout(TRIAL_TIMEOUT_MS);
      const call = async () =>
        toolData(
          await byName.get(name)!.call(args, signal ? AbortSignal.any([signal, timeout]) : timeout),
        );
      const { promise, resolve } = Promise.withResolvers<unknown>();
      // A failure is recorded here and never settles for the manager: it would log the tool's
      // error text, and queries that wait for this one would run with missing input.
      const attempt = call().then(resolve, (error: unknown) => {
        failures.add(`Query "${name}" failed: ${toolFailure(error)}`);
      });
      running.add(attempt);
      void attempt.finally(() => running.delete(attempt));
      return promise;
    },
  });
  try {
    manager.evaluateStatements(queryStatements, {
      getState: (name) => stateDeclarations[name],
      resolveRef: (name) => manager.getResult(name),
      functions: libraryFunctions,
    });
    while (running.size) {
      await Promise.all(running);
      // Queries that waited for a settled result start in the manager's own continuation.
      await nextLoopTurn();
    }
  } finally {
    manager.dispose();
  }
  signal?.throwIfAborted();
  return [...failures];
}
