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

if (import.meta.main) {
  const url = new URL("../../../packages/chatroom/src/tools/openui-spec.json", import.meta.url);
  await Bun.write(url, JSON.stringify(chatroomLibrary(), null, 2) + "\n");
}
