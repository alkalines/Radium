import {
  autoClose,
  parseExpression,
  split,
  tokenize,
  walkAST,
  type ASTNode,
} from "@openuidev/lang-core";
import { MAX_DASHBOARD_PROGRAM_BYTES } from "contracts/chatroom/dashboards";
import { openUiComponents } from "./openui-components";
import intelligentSpec from "./openui-intelligent-spec.json";
import richSpec from "./openui-spec.json";

/** The library a reply was generated against: 1 original, 2 react-ui subset, 3 Intelligent UI. */
export type OpenUiVersion = 1 | 2 | 3;

/** The version new Rich UI replies are generated with. */
export const OPENUI_VERSION = 3 satisfies OpenUiVersion;

export type OpenUiValidation = { ok: true } | { ok: false; errors: string[] };

/** The tools a dashboard may call, by the `server.tool` name programs use. */
export type DashboardToolAccess = ReadonlyMap<string, { readOnly: boolean }>;

export type OpenUiValidationOptions = {
  version: OpenUiVersion;
  /** A live preview may still miss statements that stream in later. */
  streaming?: boolean;
  /** Whether the turn allowed `HtmlView` (version 3 only). */
  htmlView?: boolean;
  /**
   * Validates a dashboard (version 3 only) instead of a chat reply: `Query`, `Mutation` and `@Run`
   * are admitted for these tools, and every problem is reported instead of the first. `"any"`
   * skips the tool list, for a browser that renders a saved dashboard: the server checks each call.
   */
  dashboard?: DashboardToolAccess | "any";
};

type Signatures = Record<string, { fields: string[]; required: string[] }>;

/**
 * What one library version may call. `calls` are the `@` steps and functions; `reserved` are
 * non-component calls written like components (`Action([...])`). `strict` keeps the version 1 and
 * 2 argument checks that predate rule objects, URL inputs and optional actions.
 */
type Dialect = {
  components: Signatures;
  calls: ReadonlySet<string>;
  reserved: ReadonlySet<string>;
  strict: boolean;
};

/** Records one problem: chat replies stop at the first, dashboards collect them all. */
type Report = (problem: string) => void;

// Shared by the server and the browser, including replay. Version 3 adds links behind Radium's
// confirmation; `@Run`, `Query` and `Mutation` stay out of every version, so replies never fetch.
const legacyActions = ["ToAssistant", "Set", "Reset"];
const legacyCalls = new Set([...legacyActions, "Count", "Sum", "Round", "Min", "Max", "Avg"]);
const none: ReadonlySet<string> = new Set();

const dialects: Record<OpenUiVersion, Dialect> = {
  1: {
    components: Object.fromEntries(
      Object.entries(openUiComponents).map(([name, spec]) => {
        const props = Object.entries(spec.props.shape);
        return [
          name,
          {
            fields: props.map(([key]) => key),
            required: props.filter(([, field]) => !field.isOptional()).map(([key]) => key),
          },
        ];
      }),
    ),
    calls: legacyCalls,
    reserved: none,
    strict: true,
  },
  2: { components: richSpec.components, calls: legacyCalls, reserved: none, strict: true },
  3: {
    components: intelligentSpec.validation.components,
    calls: new Set([...legacyActions, "OpenUrl", ...intelligentSpec.validation.functions]),
    reserved: new Set(["Action"]),
    strict: false,
  },
};

/** Version 3 plus live data. A dashboard page has no assistant to talk to. */
const dashboardDialect: Dialect = {
  ...dialects[3],
  calls: new Set([...[...dialects[3].calls].filter((name) => name !== "ToAssistant"), "Run"]),
  reserved: new Set(["Action", "Query", "Mutation"]),
};

function dialectFor(options: OpenUiValidationOptions): Dialect {
  const base = options.dashboard ? dashboardDialect : dialects[options.version];
  if (options.version !== 3 || options.htmlView) return base;
  return {
    ...base,
    components: Object.fromEntries(
      Object.entries(base.components).filter(([name]) => name !== "HtmlView"),
    ),
  };
}

function checkArgument(name: string, key: string, arg: ASTNode) {
  if (key === "rules" && arg.k !== "Null")
    throw new Error("Custom validation rules are unavailable.");
  if (
    name === "Input" &&
    key === "type" &&
    arg.k !== "Null" &&
    (arg.k !== "Str" || !["text", "email", "number"].includes(arg.v))
  )
    throw new Error("Unsupported input type.");
  if (key === "action" || key === "onClick" || key === "onSubmit") {
    if (arg.k !== "Comp" || !legacyActions.includes(arg.name)) {
      throw new Error(`${name} requires an allowed action.`);
    }
  }
}

function checkCall(node: Extract<ASTNode, { k: "Comp" }>, dialect: Dialect, report: Report) {
  if (dialect.calls.has(node.name) || dialect.reserved.has(node.name)) {
    if (node.fn && dialect.strict) report(`Unsupported function or action: @${node.name}.`);
    return;
  }
  if (node.fn) return report(`Unsupported function or action: @${node.name}.`);
  const spec = dialect.components[node.name];
  if (!spec || !Object.hasOwn(dialect.components, node.name)) {
    return report(`Unsupported component: ${node.name}.`);
  }
  const { fields, required } = spec;
  if (node.args.length > fields.length) report(`Too many arguments for ${node.name}.`);
  for (const [index, key] of fields.entries()) {
    const arg = node.args[index];
    if (!arg && required.includes(key)) report(`${node.name} requires ${key}.`);
    if (arg && dialect.strict) checkArgument(node.name, key, arg);
  }
}

/** Check every statement, including unused definitions. The higher-level parser evaluates state defaults. */
function parseStatements(code: string, dialect: Dialect, report: Report) {
  if (autoClose(code).wasIncomplete) throw new Error("Finish all strings and brackets.");
  const statements = new Map<string, ASTNode>();
  const tokens = tokenize(code);
  // split and parseExpression recover from malformed input and can silently drop trailing calls.
  const [componentToken, openParen] = tokenize("Text()").map(({ t }) => t);
  const functionToken = tokenize("@Sum()")[0]?.t;
  for (const [index, { t, v }] of tokens.entries()) {
    const name = String(v);
    // Only a call names a component: `{Hotel: 1}` and `row.Hotel` are data with capitalized keys.
    if (
      t === componentToken &&
      tokens[index + 1]?.t === openParen &&
      !Object.hasOwn(dialect.components, name) &&
      !dialect.reserved.has(name)
    )
      report(`Unsupported component: ${name}.`);
    if (t === functionToken && !dialect.calls.has(name)) {
      report(`Unsupported function or action: @${name}.`);
    }
  }
  let end = 0;
  for (const statement of split(tokens)) {
    const { id, tokens: expression, start } = statement;
    if (code.slice(end, start).trim() || !expression.length)
      throw new Error("Expected name = expression.");
    if (statements.has(id)) report(`Duplicate statement: ${id}.`);
    const node = parseExpression(expression);
    walkAST(node, (child) => {
      if (child.k === "Comp") checkCall(child, dialect, report);
    });
    statements.set(id, node);
    end = statement.end ?? code.length;
  }
  if (code.slice(end).trim()) throw new Error("Unexpected text after the program.");
  return statements;
}

const isDataSource = (node: ASTNode): node is Extract<ASTNode, { k: "Comp" }> =>
  node.k === "Comp" && (node.name === "Query" || node.name === "Mutation");

/**
 * Queries and mutations must be whole statements that name an allowed tool literally, so what a
 * dashboard can call is readable from its source. Queries only read, and only when asked: an
 * automatic refresh interval is refused.
 */
function checkDataSources(
  statements: Map<string, ASTNode>,
  tools: DashboardToolAccess | "any",
  report: Report,
) {
  for (const [id, node] of statements) {
    walkAST(node, (child) => {
      if (child !== node && isDataSource(child)) {
        report(`${id}: declare ${child.name}(...) as its own statement and use its name here.`);
      }
    });
    if (!isDataSource(node)) continue;
    if (id.startsWith("$")) report(`${id}: name a ${node.name} without $.`);
    const [tool, args] = node.args;
    if (node.name === "Query" && node.args.length > 3) {
      report(`${id}: automatic refresh is unavailable. Remove the fourth Query argument.`);
    }
    if (args && args.k !== "Obj" && args.k !== "Null") {
      report(`${id}: write the ${node.name} arguments as an object.`);
    }
    if (tool?.k !== "Str") {
      report(`${id}: ${node.name} needs a tool name in quotes.`);
      continue;
    }
    if (tools === "any") continue;
    const access = tools.get(tool.v);
    if (!access) {
      report(`${id}: "${tool.v}" is not an available tool. Call guide for the allowed tools.`);
    } else if (node.name === "Query" && !access.readOnly) {
      report(`${id}: "${tool.v}" is not marked read-only, so it cannot be used in a Query.`);
    }
  }
}

/** Bound reference expansion before a renderer materializes repeated subtrees. */
function checkReferences(statements: Map<string, ASTNode>, streaming: boolean) {
  // `@Each(list, "item", template)` binds `item` inside its template, not as a statement.
  const loopVariables = new Set<string>();
  for (const expression of statements.values()) {
    walkAST(expression, (node) => {
      const name = node.k === "Comp" && node.name === "Each" ? node.args[1] : undefined;
      if (name?.k === "Str") loopVariables.add(name.v);
    });
  }
  let budget = 8192;
  const path = new Set<string>();
  function visit(name: string) {
    const expression = statements.get(name);
    if (!expression && streaming) return;
    if (!expression) throw new Error(`Missing statement: ${name}.`);
    if (path.has(name) || path.size >= 64) throw new Error(`Circular or deep reference: ${name}.`);
    path.add(name);
    walkAST(expression, (node) => {
      if (--budget < 0) throw new Error("Simplify repeated references.");
      if (node.k === "Ref" && !loopVariables.has(node.n)) visit(node.n);
    });
    path.delete(name);
  }
  visit("root");
}

/** Never evaluate expressions or run actions. Only live previews may have unresolved references. */
export function validateOpenUi(code: string, options: OpenUiValidationOptions): OpenUiValidation {
  const maxBytes = options.dashboard ? MAX_DASHBOARD_PROGRAM_BYTES : 32768;
  if (code.length > maxBytes || new TextEncoder().encode(code).length > maxBytes) {
    return { ok: false, errors: [`OpenUI programs must fit in ${maxBytes / 1024} KiB.`] };
  }
  const problems = new Set<string>();
  const report: Report = (problem) => {
    if (!options.dashboard) throw new Error(problem);
    problems.add(problem);
  };
  try {
    const dialect = dialectFor(options);
    const statements = parseStatements(code, dialect, report);
    if (options.dashboard) checkDataSources(statements, options.dashboard, report);
    const root = statements.get("root");
    if (root?.k !== "Comp" || !Object.hasOwn(dialect.components, root.name))
      throw new Error("Declare root = Component(...).");
    checkReferences(statements, options.streaming ?? false);
  } catch (error) {
    problems.add(error instanceof Error ? error.message : "Invalid OpenUI program.");
  }
  return problems.size ? { ok: false, errors: [...problems] } : { ok: true };
}
