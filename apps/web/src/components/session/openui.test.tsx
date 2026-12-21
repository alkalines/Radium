import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantText } from "./openui";
import OpenUiRenderer from "./openui-renderer";
import { chatroomLibrary } from "../../../scripts/generate-openui";
import spec from "../../../../../packages/chatroom/src/tools/openui-spec.json";
import { inlineBlocks } from "chatroom/tools/openui-blocks";
import { openUiPrompt } from "chatroom/tools/openui-prompt";

function render(code: string, streaming = false, version: 1 | 2 = 2) {
  return renderToStaticMarkup(<OpenUiRenderer program={{ code, streaming, version }} />);
}

test("the exported Chatroom schema and every prompt example match the active library", () => {
  expect(chatroomLibrary()).toEqual(spec);
  for (const block of inlineBlocks(openUiPrompt(["openui"]) ?? "")) {
    if (block.kind === "program") expect(render(block.code)).toContain("<fieldset");
  }
});

test("the station example renders a status card with a follow-up button", () => {
  const html = render(`root = Stack([station])
station = Card([header, status, actions])
header = CardHeader("Space Station Aurora", "Mission Control")
status = TextContent("Life support nominal. Solar array: 24 kW.")
actions = Buttons([details], "row")
details = Button("Show docking checklist", @ToAssistant("Show the docking simulation checklist"))`);
  expect(html).toMatch(/Space Station Aurora[\s\S]*Mission Control[\s\S]*Life support nominal/);
  expect(html).toMatch(/<button[^>]*>Show docking checklist<\/button>/);
});

test("a report can combine tabs and a column-oriented table", () => {
  const html =
    render(`root = Stack([Table([Col("Team", ["Aurora"]), Col("Wins", [5])]), Tabs([summary, more])])
summary = TabItem("data", "Standings", [TextContent("First place")])
more = TabItem("details", "Details", [TextContent("More")])`);
  expect(html).toContain("Standings");
  expect(html).toContain("Aurora");
  expect(html).toContain("Wins");
});

test("streamed content renders while incomplete and invalid programs stay quiet until finished", () => {
  expect(render('root = Stack([TextContent("First"),TextContent("Sec', true)).toContain("First");
  expect(render('root = Stack([first, second])\nfirst = TextContent("Early")', true)).toContain(
    "Early",
  );
  expect(render("root = Unknown(", true)).toBe("");
  expect(render("root = Unknown()")).toContain("OpenUI source");
  const text = render(
    'root = Stack([TextContent("<script>bad()</script> ![pixel](https://example.org)")])',
  );
  expect(text).toContain("&lt;script&gt;");
  expect(text).not.toContain("<script>");
  expect(text).not.toContain("<img");
});

test("older replies retain their original form and text signatures", () => {
  const code =
    'root = Form([TextInput("note", "Note", $note)], "Send", @ToAssistant("Note: " + $note))\n$note = ""';
  expect(render(code, false, 1)).toContain('name="note"');
  expect(render('root = Text("Stored")', false, 1)).toContain("Stored</p>");
  expect(render(code, true, 1)).toContain("disabled");
  expect(render('root = Button("Go", @OpenUrl("https://example.org"))')).toContain("OpenUI source");
});

test("only enabled replies interpret fences, and rejected source stays between the paragraphs", () => {
  const part = {
    text: 'Before\n```openui-lang\nroot = Text("Blocked")\n```\nAfter',
    rejectedPrograms: [7],
  };
  const stored = renderToStaticMarkup(
    <AssistantText part={part} metadata={{ openUi: true }} live={false} />,
  );
  expect(stored).toMatch(/Before[\s\S]*OpenUI source[\s\S]*Blocked[\s\S]*After/);
  const plain = renderToStaticMarkup(<AssistantText part={part} metadata={{}} live={false} />);
  expect(plain).not.toContain("OpenUI source");
});
