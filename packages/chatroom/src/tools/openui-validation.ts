import {
  autoClose,
  parseExpression,
  split,
  tokenize,
  walkAST,
  type ASTNode,
} from "@openuidev/lang-core";
import { openUiComponents } from "./openui-components";
import { inlineBlocks } from "./openui-blocks";
import intelligentSpec from "./openui-intelligent-spec.json";
import richSpec from "./openui-spec.json";

/** The library a reply was generated against: 1 original, 2 react-ui subset, 3 Intelligent UI. */
export type OpenUiVersion = 1 | 2 | 3;

/** The version new Rich UI replies are generated with. */
export const OPENUI_VERSION = 3 satisfies OpenUiVersion;

export type OpenUiValidation = { ok: true } | { ok: false; errors: string[] };

export type OpenUiValidationOptions = {
  version: OpenUiVersion;
  /** A live preview may still miss statements that stream in later. */
  streaming?: boolean;
  /** Whether the turn allowed `HtmlView` (version 3 only). */
  htmlView?: boolean;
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

// Shared by the server and the browser, including replay. Version 3 adds links behind Radium's
// confirmation; `@Run`, `Query` and `Mutation` stay out of every version, so programs never fetch.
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

function checkCall(node: Extract<ASTNode, { k: "Comp" }>, dialect: Dialect) {
  if (dialect.calls.has(node.name) || dialect.reserved.has(node.name)) {
    if (node.fn && dialect.strict) throw new Error(`Unsupported function @${node.name}.`);
    return;
  }
  if (node.fn) throw new Error(`Unsupported function @${node.name}.`);
  const spec = dialect.components[node.name];
  if (!spec || !Object.hasOwn(dialect.components, node.name)) {
    throw new Error(`Unsupported component or action: ${node.name}.`);
  }
  const { fields, required } = spec;
  if (node.args.length > fields.length) throw new Error(`Too many arguments for ${node.name}.`);
  for (const [index, key] of fields.entries()) {
    const arg = node.args[index];
    if (!arg && required.includes(key)) {
      throw new Error(`${node.name} requires ${key}.`);
    }
    if (arg && dialect.strict) checkArgument(node.name, key, arg);
  }
}

/** Check every statement, including unused definitions. The higher-level parser evaluates state defaults. */
function parseStatements(code: string, dialect: Dialect) {
  if (autoClose(code).wasIncomplete) throw new Error("Finish all strings and brackets.");
  const statements = new Map<string, ASTNode>();
  const tokens = tokenize(code);
  // split and parseExpression recover from malformed input and can silently drop trailing calls.
  const componentToken = tokenize("Text()")[0]?.t;
  const functionToken = tokenize("@Sum()")[0]?.t;
  for (const { t, v } of tokens) {
    const name = String(v);
    if (
      t === componentToken &&
      !Object.hasOwn(dialect.components, name) &&
      !dialect.reserved.has(name)
    )
      throw new Error(`Unsupported component: ${name}.`);
    if (t === functionToken && !dialect.calls.has(name)) {
      throw new Error(`Unsupported function or action: @${name}.`);
    }
  }
  let end = 0;
  for (const statement of split(tokens)) {
    const { id, tokens: expression, start } = statement;
    if (code.slice(end, start).trim() || !expression.length)
      throw new Error("Expected name = expression.");
    if (statements.has(id)) throw new Error(`Duplicate statement: ${id}.`);
    const node = parseExpression(expression);
    walkAST(node, (child) => {
      if (child.k === "Comp") checkCall(child, dialect);
    });
    statements.set(id, node);
    end = statement.end ?? code.length;
  }
  if (code.slice(end).trim()) throw new Error("Unexpected text after the program.");
  return statements;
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

/**
 * Seal rejection offsets alongside the original text, leaving surrounding prose untouched. Replies
 * are generated with {@link OPENUI_VERSION}.
 */
export function rejectedPrograms(text: string, options: { htmlView: boolean }) {
  return inlineBlocks(text).flatMap((block) =>
    block.kind === "program" &&
    (!block.closed ||
      !validateOpenUi(block.code, { version: OPENUI_VERSION, htmlView: options.htmlView }).ok)
      ? [block.offset]
      : [],
  );
}

/** Never evaluate expressions or run actions. Only live previews may have unresolved references. */
export function validateOpenUi(code: string, options: OpenUiValidationOptions): OpenUiValidation {
  if (code.length > 32768 || new TextEncoder().encode(code).length > 32768) {
    return { ok: false, errors: ["OpenUI programs must fit in 32 KiB."] };
  }
  try {
    const base = dialects[options.version];
    const dialect =
      options.version === 3 && !options.htmlView
        ? {
            ...base,
            components: Object.fromEntries(
              Object.entries(base.components).filter(([name]) => name !== "HtmlView"),
            ),
          }
        : base;
    const statements = parseStatements(code, dialect);
    const root = statements.get("root");
    if (root?.k !== "Comp" || !Object.hasOwn(dialect.components, root.name))
      throw new Error("Declare root = Component(...).");
    checkReferences(statements, options.streaming ?? false);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : "Invalid OpenUI program."],
    };
  }
}
