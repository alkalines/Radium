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
import richSpec from "./openui-spec.json";

/** Shared by the server and the browser, including replay. */
export const openUiActions = ["ToAssistant", "Set", "Reset"];
export const openUiFunctions = ["Count", "Sum", "Round", "Min", "Max", "Avg"];

export type OpenUiValidation = { ok: true } | { ok: false; errors: string[] };

type Signatures = Record<string, { fields: string[]; required: string[] }>;
const legacy: Signatures = Object.fromEntries(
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
);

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
    if (arg.k !== "Comp" || !openUiActions.includes(arg.name)) {
      throw new Error(`${name} requires an allowed action.`);
    }
  }
}

function checkCall(node: Extract<ASTNode, { k: "Comp" }>, components: Signatures) {
  if (node.fn) throw new Error(`Unsupported function @${node.name}.`);
  const spec = components[node.name];
  if (!spec || !Object.hasOwn(components, node.name)) {
    if (openUiActions.includes(node.name) || openUiFunctions.includes(node.name)) return;
    throw new Error(`Unsupported component or action: ${node.name}.`);
  }
  const { fields, required } = spec;
  if (node.args.length > fields.length) throw new Error(`Too many arguments for ${node.name}.`);
  for (const [index, key] of fields.entries()) {
    const arg = node.args[index];
    if (!arg && required.includes(key)) {
      throw new Error(`${node.name} requires ${key}.`);
    }
    if (arg) checkArgument(node.name, key, arg);
  }
}

/** Check every statement, including unused definitions. The higher-level parser evaluates state defaults. */
function parseStatements(code: string, components: Signatures) {
  if (autoClose(code).wasIncomplete) throw new Error("Finish all strings and brackets.");
  const statements = new Map<string, ASTNode>();
  const tokens = tokenize(code);
  // split and parseExpression recover from malformed input and can silently drop trailing calls.
  const componentToken = tokenize("Text()")[0]?.t;
  const functionToken = tokenize("@Sum()")[0]?.t;
  for (const { t, v } of tokens) {
    if (t === componentToken && !Object.hasOwn(components, String(v)))
      throw new Error(`Unsupported component: ${v}.`);
    if (
      t === functionToken &&
      !openUiActions.includes(String(v)) &&
      !openUiFunctions.includes(String(v))
    ) {
      throw new Error(`Unsupported function or action: @${v}.`);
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
      if (child.k === "Comp") checkCall(child, components);
    });
    statements.set(id, node);
    end = statement.end ?? code.length;
  }
  if (code.slice(end).trim()) throw new Error("Unexpected text after the program.");
  return statements;
}

/** Bound reference expansion before a renderer materializes repeated subtrees. */
function checkReferences(statements: Map<string, ASTNode>, streaming: boolean) {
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
      if (node.k === "Ref") visit(node.n);
    });
    path.delete(name);
  }
  visit("root");
}

/** Seal rejection offsets alongside the original text, leaving surrounding prose untouched. */
export function rejectedPrograms(text: string) {
  return inlineBlocks(text).flatMap((block) =>
    block.kind === "program" && (!block.closed || !validateOpenUi(block.code).ok)
      ? [block.offset]
      : [],
  );
}

/** Never evaluate expressions or run actions. Only live previews may have unresolved references. */
export function validateOpenUi(
  code: string,
  streaming = false,
  version: 1 | 2 = 2,
): OpenUiValidation {
  if (code.length > 32768 || new TextEncoder().encode(code).length > 32768) {
    return { ok: false, errors: ["OpenUI programs must fit in 32 KiB."] };
  }
  try {
    const components = version === 1 ? legacy : richSpec.components;
    const statements = parseStatements(code, components);
    const root = statements.get("root");
    if (root?.k !== "Comp" || !Object.hasOwn(components, root.name))
      throw new Error("Declare root = Component(...).");
    checkReferences(statements, streaming);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : "Invalid OpenUI program."],
    };
  }
}
