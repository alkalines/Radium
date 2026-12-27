import { generateSystemPrompt } from "@openuidev/lang-core";

import intelligent from "../tools/openui-intelligent-spec.json";
import { promptLibrary } from "../tools/openui-prompt";
import type { DashboardTool } from "./program";

const GUIDANCE = `# Dashboards

A dashboard is one openui-lang program that a person saves and opens again later. It reloads its data from the workspace's tools every time, without you.

## Rules
- Data comes from Query statements, never from values you copied out of a tool result or the conversation. Call a tool first to learn the shape of its result, then write the query against that shape.
- A Query may use only the read-only tools marked "Query" below. Anything that changes something is a Mutation, runs from a button, and asks the viewer to approve each click.
- Every filter you show feeds every query it affects.
- Start with the key figures, then the charts, then the detail. Give every chart and table a title with its unit.
- There is no assistant on the page: do not write buttons that send a message.
- To edit, send only the statements that change. The same name replaces a statement, a new name adds one, and name = null deletes one. Whatever root no longer uses is removed.
- A query's result is the tool's structured content, or its text parsed as JSON. Turn records into table rows with @Each: \`Table(["Issue", "State"], @Each(issues.items, "issue", [issue.title, issue.state]))\`.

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

Bind each input to a $variable and use it in a Mutation's arguments. Run the mutation, then the queries it changes, then reset the inputs:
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
  ["@Run, @ToAssistant, @OpenUrl", "@Run, @OpenUrl"],
  ["their values go with any @ToAssistant inside, once", "its Button runs once"],
  [
    /or sits in a Form whose submit Button sends a short first-person @ToAssistant \([^)]*\); the form values go with it\./,
    "or sits in a Form whose submit Button runs a Mutation with it.",
  ],
  [/^Buttons without an action automatically send.*\n/m, ""],
  [
    /^(An action wires a button click to operations\.).*$/m,
    "$1 Put several steps in Action([...]). Steps execute in order.",
  ],
  [
    / If the user asks for functionality that doesn't match any available tool, use realistic mock data[^\n]*/,
    " If no listed tool provides what the user asks for, say so instead of inventing data.",
  ],
  [
    /^Use these with Query\(\) for read operations or Mutation\(\) for write operations\..*$/m,
    "Tools marked Query are read-only and may be used in Query(). Tools marked Mutation may only be used in Mutation().",
  ],
  [
    /^4\. Use the real data from step 1 as condensed Query defaults.*$/m,
    "4. Use empty Query defaults of the same shape, e.g. {rows: []}, so the page never shows old numbers",
  ],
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
        : `${GUIDANCE}\n\nNo MCP server selected in this chat has a tool marked read-only, so no query can run. Tell the user instead of drafting a dashboard.`,
      toolCalls: true,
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
