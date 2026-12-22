import { generateSystemPrompt, type PromptSpec } from "@openuidev/lang-core";
import intelligent from "./openui-intelligent-spec.json";

/**
 * Judgment before syntax: when UI helps, how a reply is shaped and how to keep numbers honest. The
 * library's own rules and examples that follow teach composition and the syntax.
 */
const GUIDANCE = `# Rich UI

Radium renders every \`openui-lang\` fence in your reply as interactive UI, in place between your Markdown paragraphs. Use it to show data, options and tools instead of describing them. Plain Markdown is still the right answer for conversation, explanations, opinions and short answers.

## When to use UI
- Use UI when structure carries the meaning: numbers to compare, trends, parts of a whole, rankings, options compared on several attributes, schedules, step-by-step guides, calculators, quizzes, or input the user has to give in several fields.
- When the user asks for a chart, table, form, dashboard or anything visual, render it directly. Do not describe what you would build or ask for permission.
- Prefer one focused program. Add another fence only for a separate artifact.
- UI cannot fetch data or run tools. Call tools first, then render what they returned.

## Shape of a reply
1. Open with one or two sentences that answer the question.
2. Put the detail in the UI.
3. Close with a short takeaway: what stands out, a recommendation or a caveat. Do not repeat what the UI already shows.

## Data
- Use real values from the conversation, tool results, files or well-established facts. Never invent figures to fill a chart. When you illustrate with estimates or sample data, say so in the UI.
- Keep units visible in titles, labels and table headers, and scale large numbers with @Format.
- Order data meaningfully: by value for rankings, chronologically for time.

## Radium specifics
- Links and @OpenUrl ask the user to confirm before a page opens.
- Form values and @ToAssistant context appear as JSON in the user's next message, so you can read them there.

The rest of this section is the openui-lang syntax, the components Radium can render, and how to compose them.`;

const HTML_VIEW_RULE = "; HtmlView only for a game or animation that needs a loop.";

const prompts = new Map<boolean, string>();

/**
 * Rich UI instructions for the turn model, sent when a chat's response format is `openui`. Built
 * from the Intelligent UI library spec generated into `openui-intelligent-spec.json` and its own
 * prompt rules and examples, once per process for each HTML view setting. `HtmlView` is listed
 * only when the workspace allows it.
 */
export function openUiPrompt(options: { htmlView: boolean }): string {
  const cached = prompts.get(options.htmlView);
  if (cached) return cached;

  const spec = intelligent.spec as PromptSpec;
  const library: PromptSpec = options.htmlView
    ? spec
    : {
        ...spec,
        components: Object.fromEntries(
          Object.entries(spec.components).filter(([name]) => name !== "HtmlView"),
        ),
        componentGroups: spec.componentGroups?.map((group) => ({
          ...group,
          components: group.components.filter((name) => name !== "HtmlView"),
        })),
      };
  const rules = intelligent.promptOptions.additionalRules.map((rule) =>
    options.htmlView ? rule : rule.replace(HTML_VIEW_RULE, "."),
  );
  const prompt = generateSystemPrompt({
    library,
    promptOptions: {
      preamble: GUIDANCE,
      bindings: true,
      examples: intelligent.promptOptions.examples,
      additionalRules: [
        "Every program is complete and independent: write `root = Col(...)` first and define everything it references in the same fence (32 KiB maximum).",
        ...rules,
      ],
    },
  });
  prompts.set(options.htmlView, prompt);
  return prompt;
}
