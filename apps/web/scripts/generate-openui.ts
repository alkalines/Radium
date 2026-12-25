import { additionalRules, examples } from "@openuidev/intelligent-ui-library";
import { generateSystemPrompt, type PromptSpec } from "@openuidev/lang-core";
import { intelligentLibrary } from "../src/components/session/openui-intelligent";
import { richLibrary } from "../src/components/session/openui-rich";

/** Export signatures and positional checks only. Upstream child unions include unregistered components. */
export function chatroomLibrary() {
  const { root, components } = richLibrary.toSpec();
  const schema = richLibrary.toJSONSchema();
  const entries = Object.entries(components).map(([name, spec]) => {
    const definition = schema?.$defs?.[name];
    if (!definition?.properties) throw new Error(`Missing OpenUI schema: ${name}`);
    const fields = Object.keys(definition.properties);
    const required = [...(definition.required ?? [])];
    if (name === "Button") required.push("action");
    const signature = spec.signature
      .replace(/\b[A-Z]\w*(?: \| [A-Z]\w*)+/g, (union) =>
        union
          .split(" | ")
          .filter((child) => Object.hasOwn(components, child))
          .join(" | "),
      )
      .replace(/rules\?: \{[^}]*\}/g, "rules?: null")
      .replace(' | "password"', "")
      .replace(' | "url"', "")
      .replace("action?: ActionExpression", "action: ActionExpression");
    return [name, { signature, description: spec.description, fields, required }] as const;
  });
  return { root, components: Object.fromEntries(entries) };
}

/**
 * Builtin `@` functions are not exported by lang-core; its prompt lists every one the runtime
 * evaluates (builtins and the library's own), so the list is read from there.
 */
function intelligentFunctions(spec: PromptSpec) {
  const prompt = generateSystemPrompt({
    library: spec,
    promptOptions: { bindings: true, builtinFunctions: true },
  });
  const section = /## Built-in Functions\n([\s\S]*?)\n## /.exec(prompt)?.[1];
  if (!section) throw new Error("Missing built-in function section");
  return [...section.matchAll(/^@(\w+)\(/gm)].map((match) => match[1]!);
}

/**
 * The Intelligent UI library (reply version 3) for Chatroom: the prompt spec and options the
 * server generates guidance from, and the positional fields and callable names it validates with.
 */
export function chatroomIntelligentLibrary() {
  // Prompts read signatures and descriptions; the JSON schema `toSpec` also embeds is left out.
  const { root, components: prompted, componentGroups, functions } = intelligentLibrary.toSpec();
  const spec: PromptSpec = { root, components: prompted, componentGroups, functions };
  const schema = intelligentLibrary.toJSONSchema();
  const components = Object.fromEntries(
    Object.keys(spec.components).map((name) => {
      const definition = schema?.$defs?.[name];
      if (!definition?.properties) throw new Error(`Missing OpenUI schema: ${name}`);
      return [
        name,
        { fields: Object.keys(definition.properties), required: [...(definition.required ?? [])] },
      ] as const;
    }),
  );
  return {
    spec,
    validation: { components, functions: intelligentFunctions(spec) },
    promptOptions: { additionalRules, examples },
  };
}

if (import.meta.main) {
  const tools = new URL("../../../packages/chatroom/src/tools/", import.meta.url);
  await Bun.write(
    new URL("openui-spec.json", tools),
    JSON.stringify(chatroomLibrary(), null, 2) + "\n",
  );
  await Bun.write(
    new URL("openui-intelligent-spec.json", tools),
    JSON.stringify(chatroomIntelligentLibrary(), null, 2) + "\n",
  );
  // Argument types, so the server rejects exactly the programs the client would.
  await Bun.write(
    new URL("openui-intelligent-schema.json", tools),
    JSON.stringify(intelligentLibrary.toJSONSchema(), null, 2) + "\n",
  );
}
