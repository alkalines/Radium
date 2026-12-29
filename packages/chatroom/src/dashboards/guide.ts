import { generateSystemPrompt } from "@openuidev/lang-core";

import intelligent from "../tools/openui-intelligent-spec.json";
import { promptLibrary } from "../tools/openui-prompt";
import type { DashboardTool } from "./program";

const GUIDANCE = `# Dashboards

To make a dashboard, call create with a title and a complete openui-lang program, starting with root = Col(...). Do not put the program in a chat reply or include fences in the argument. Only a successful create shows a draft card. Tell the user to press Save to add the page to Dashboards.

## Rules
- Self-contained dashboards need no MCP tools. Use local values, $bindings and calculations for calculators, simulations and supplied programs. Label illustrative data clearly. Saving keeps the program and initial values, not changes made while viewing it.
- For live data, inspect the relevant read-only tool first, then use Query, never copied tool results. If the requested source is unavailable, explain what is missing; do not invent results or substitute a demo.
- Only tools marked Query may be queried. External writes require a listed Mutation tool and the viewer's approval on each click. Local controls use @Set and @Reset.
- Every filter changes the displayed data and feeds every query it affects.
- Start with the key figures, then the charts, then the detail. Give every chart and table a title with its unit.
- There is no assistant on the page: do not write buttons that send a message.
- To edit, send only the statements that change. The same name replaces a statement, a new name adds one, and name = null deletes one. Whatever root no longer uses is removed.
- If validation says "Simplify repeated references", avoid repeating long calculation chains. Bind a derived result once inside @Each([result], "item", ...) and use item in that template.

create and edit check the whole program and run each query once. If they return errors, fix those statements and call again: nothing was saved.`;

// Upstream teaches filters and forms with components of its other library.
const FILTERS = `## Interactive Filters

1. Declare a $variable with a default: \`$state = "open"\`
2. Bind it as the first argument of an input: \`SegmentedControl($state, ["open", "closed"])\`, \`Select($days, [{value: "7", label: "Last 7 days"}, {value: "30", label: "Last 30 days"}], "Period")\` or \`DatePicker($from, "From")\`
3. Use it in the arguments of every query it affects: \`issues = Query("server.tool", {state: $state}, {items: []})\`. Changing the input runs those queries again.

- $variables hold one string or number. Dates are "YYYY-MM-DD" strings: use two DatePickers for a range, and @AddDays(@Today(), -7) for a relative day.
- When a tool cannot filter by itself, filter its result instead: \`shown = @Filter(issues.items, "state", "==", $state)\`, or @Between and @Bucket for dates.
- Never show a filter that changes nothing.
`;
const FORMS = `## Forms

Use @Set for local changes. For external writes, bind inputs to a Mutation's arguments. Run it, refresh any affected queries, then reset the inputs:
\`\`\`
$title = ""
created = Mutation("server.create_tool", {title: $title})
form = Form([Input($title, "Title", "text", null, {required: true}), Button("Create", Action([@Run(created), @Run(items), @Reset($title)]))])
\`\`\`
`;

/**
 * Parts of the upstream prompt that are wrong for a dashboard: polling, talking to an assistant,
 * invented data, and another library's components. The guide's test fails when upstream rewords
 * one, so an update cannot bring them back unnoticed.
 */
const CORRECTIONS: ReadonlyArray<[string | RegExp, string]> = [
  [/## Interactive Filters\n[\s\S]*?(?=\n## Forms\n)/, FILTERS],
  [/## Forms\n[\s\S]*?(?=\n## Data Workflow\n)/, FORMS],
  [/### Default values for Query results\n[\s\S]*?(?=\nCRITICAL: )/, ""],
  [", refreshInterval?)", ")"],
  [/^- Fourth arg \(optional\): refresh interval.*\n/m, ""],
  [/^- @ToAssistant\(.*\n/m, ""],
  ["@ToAssistant, @OpenUrl", "@OpenUrl"],
  ["their values go with any @ToAssistant inside, once", "its Button runs once"],
  [
    / or sits in a Form whose submit Button sends a short first-person @ToAssistant \([^)]*\); the form values go with it\./,
    " or submits a Form with an explicit action.",
  ],
  [/^Buttons without an action automatically send.*\n/m, ""],
  [" Without an action it sends its label to the assistant.", " Always supply an action."],
  [
    /^(An action wires a button click to operations\.).*$/m,
    "$1 Put several steps in Action([...]). Steps execute in order.",
  ],
  [
    / If the user asks for functionality that doesn't match any available tool, use realistic mock data[^\n]*/,
    " Never invent a missing live source.",
  ],
  [
    /^Use these with Query\(\) for read operations or Mutation\(\) for write operations\..*$/m,
    "Tools marked Query are read-only and may be used in Query(). Tools marked Mutation may only be used in Mutation().",
  ],
  [
    /## Data Workflow\n[\s\S]*?(?=## Available Tools|## Hoisting)/,
    "## Live data only\nUse empty Query defaults that match the result shape, e.g. {rows: []}. A query returns structured content or text parsed as JSON. Derive figures from its result, not copied values.\n\n",
  ],
  [
    "Every visible filter $binding appears in at least one Query args object.",
    "Every filter changes the displayed data.",
  ],
  ["## Edit Mode", "## Edit Mode (edit only; create needs the complete program)"],
  [/TextContent\(/g, "Text("],
  [/ → any$/gm, ""],
];

/** What the model needs to write a dashboard with `tools`: rules, syntax, components and tools. */
export function dashboardGuide(options: {
  htmlView: boolean;
  tools: readonly DashboardTool[];
}): string {
  const queryable = options.tools.some((tool) => tool.readOnly);
  const prompt = generateSystemPrompt({
    library: promptLibrary(options.htmlView),
    promptOptions: {
      preamble: queryable
        ? GUIDANCE
        : `${GUIDANCE}\n\nNo read-only tool is available. Do not use Query. For a self-contained dashboard, proceed directly to create.`,
      toolCalls: options.tools.length > 0,
      bindings: true,
      editMode: true,
      tools: options.tools.map((tool) => ({
        name: tool.name,
        description: `${tool.readOnly ? "Query" : "Mutation"}. ${tool.description ?? ""}`.trim(),
        inputSchema: tool.inputSchema,
        outputSchema: {},
      })),
      additionalRules: intelligent.promptOptions.additionalRules.filter(
        (rule) =>
          !rule.includes("@ToAssistant") && (options.htmlView || !rule.includes("HtmlView")),
      ),
    },
  });
  return CORRECTIONS.reduce((text, [from, to]) => text.replace(from, to), prompt);
}
