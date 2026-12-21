import { generateSystemPrompt } from "@openuidev/lang-core";
import library from "./openui-spec.json";
import { openUiFunctions } from "./openui-validation";
import { OPENUI_TOOL_SET_ID } from "contracts/chatroom/tools";

/** OpenUI 1.3 also suggests navigation and patching a persistent dashboard. Each chat block stands alone. */
export function openUiPrompt(enabled: readonly string[]) {
  if (!enabled.includes(OPENUI_TOOL_SET_ID)) return undefined;
  const generated = generateSystemPrompt({
    library,
    promptOptions: {
      inlineMode: true,
      bindings: true,
      builtinFunctions: false,
      toolCalls: false,
      preamble:
        "Radium renders openui-lang fences as interactive UI in this chat. When asked for UI, render it directly. Use cards, tabs, charts, tables and forms when they help. Use only the registered signatures below.",
    },
  });
  const instructions = generated
    .replace(/^Props typed `ActionExpression`.*$/m, "")
    .replace(/## Action — Button Behavior[\s\S]*?(?=## Hoisting)/, "")
    .replace(
      /You are in inline mode[\s\S]*?## Important Rules/,
      `Answer in ordinary Markdown whenever it suffices. To include UI, put a complete independent program in each openui-lang fence (32 KiB maximum). You can include prose before and after it.

For a status card with a follow-up:

\`\`\`openui-lang
root = Stack([summary])
summary = Card([CardHeader("System status", "Today"), TextContent("All services available."), actions])
actions = Buttons([Button("Details", @ToAssistant("Show service details"))], "row")
\`\`\`

For a comparison:

\`\`\`openui-lang
root = Stack([Card([CardHeader("Wins"), chart])])
chart = BarChart(["Red", "Blue"], [Series("Wins", [3, 5])])
\`\`\`

For a form:

\`\`\`openui-lang
root = Stack([Form("feedback", actions, [field])])
$note = ""
field = FormControl("Note", Input("note", "Write a note", "text", null, $note))
actions = Buttons([Button("Submit", @ToAssistant("Note: " + $note))])
\`\`\`

## Important Rules`,
    );
  return [
    "# OpenUI",
    instructions,
    `Functions: ${openUiFunctions.map((name) => `@${name}`).join(", ")}.`,
    "Use one action: @ToAssistant(message) for a new user turn, @Set($name, value) or @Reset($name) for local state.",
  ].join("\n");
}
