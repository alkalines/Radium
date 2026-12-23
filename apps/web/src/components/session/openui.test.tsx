import { afterEach, beforeAll, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActionEvent } from "@openuidev/react-lang";
import { AssistantText, HtmlViewsAllowed, prepareOpenUi, type Program } from "./openui";
import OpenUiRenderer, { actionMessage } from "./openui-renderer";
import { intelligentLibrary, proxiedImageSrc } from "./openui-intelligent";
import { chatroomIntelligentLibrary, chatroomLibrary } from "../../../scripts/generate-openui";
import spec from "../../../../../packages/chatroom/src/tools/openui-spec.json";
import intelligentSchema from "../../../../../packages/chatroom/src/tools/openui-intelligent-schema.json";
import intelligentSpec from "../../../../../packages/chatroom/src/tools/openui-intelligent-spec.json";

function render(
  code: string,
  streaming = false,
  version: Program["version"] = 2,
  htmlView = false,
) {
  return renderToStaticMarkup(
    <OpenUiRenderer
      program={{ code, streaming, repairing: false, replyWritten: false, version, htmlView }}
    />,
  );
}

function reply(part: { text: string }, metadata: object, live = false, messageLive = live) {
  return renderToStaticMarkup(
    <AssistantText
      part={part}
      metadata={metadata}
      live={live}
      messageLive={messageLive}
      replyWritten={messageLive && !live}
    />,
  );
}

// Static markup cannot wait for the lazy renderer, so load it as opening a saved chat does.
beforeAll(() =>
  prepareOpenUi([
    {
      id: "a",
      role: "assistant",
      metadata: { openUi: true },
      parts: [{ type: "text", text: "```openui-lang\n```" }],
    },
  ]),
);

afterEach(() => {
  Reflect.deleteProperty(globalThis, "location");
});

test("the exported Chatroom schemas match the active libraries", () => {
  expect(chatroomLibrary()).toEqual(spec);
  expect(JSON.parse(JSON.stringify(chatroomIntelligentLibrary()))).toEqual(intelligentSpec);
  expect(JSON.parse(JSON.stringify(intelligentLibrary.toJSONSchema()))).toEqual(intelligentSchema);
});

test("every Intelligent UI prompt example renders without falling back to source", () => {
  for (const example of intelligentSpec.promptOptions.examples) {
    const html = render(example.slice(example.indexOf("\n\n") + 2), false, 3);
    expect(html).toContain("<fieldset");
    expect(html).not.toContain("OpenUI source");
  }
});

test("a version 3 reply renders a title, badges and a chart", () => {
  const html = render(
    `root = Col([Title("Ad spend vs sales", "xl"), Row([Badge("ROI 121.8%", "success")]), chart])
chart = Chart("bar", [{month: "Jan", spend: 4, sales: 9}, {month: "Feb", spend: 5, sales: 11}], "month", ["spend", "sales"])`,
    false,
    3,
  );
  expect(html).toContain("Ad spend vs sales");
  expect(html).toContain("ROI 121.8%");
  expect(html).not.toContain("OpenUI source");
});

test("remote images load through the Radium proxy and other schemes are dropped", () => {
  Object.defineProperty(globalThis, "location", {
    value: { origin: "https://radium.test" },
    configurable: true,
  });
  expect(proxiedImageSrc(" https://img.example/a.jpg?x=1 ")).toBe(
    "https://radium.test/api/openui/image?url=https%3A%2F%2Fimg.example%2Fa.jpg%3Fx%3D1",
  );
  expect(proxiedImageSrc("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
  expect(proxiedImageSrc("javascript:alert(1)")).toBeNull();
  expect(proxiedImageSrc("/api/files/1")).toBeNull();
  const html = render('root = Col([Image("https://img.example/a.jpg", "Tower")])', false, 3);
  expect(html).toContain("https://radium.test/api/openui/image?url=");
  expect(html).not.toContain('src="https://img.example');
});

test("HTML views run only when the reply allowed them and the workspace still does", () => {
  const code = 'root = Col([HtmlView("<p>game</p>", 200, "Game")])';
  expect(render(code, false, 3, false)).toContain("OpenUI source");
  expect(render(code, false, 3, true)).toContain("turned off in this workspace");
  const allowed = renderToStaticMarkup(
    <HtmlViewsAllowed.Provider value>
      <OpenUiRenderer
        program={{
          code,
          streaming: false,
          repairing: false,
          replyWritten: false,
          version: 3,
          htmlView: true,
        }}
      />
    </HtmlViewsAllowed.Provider>,
  );
  expect(allowed).toContain("<iframe");
  expect(allowed).toContain('sandbox="allow-scripts"');
});

test("form values and context travel visibly in the version 3 message", () => {
  const event: ActionEvent = {
    type: "continue_conversation",
    params: { context: { orderId: 42 } },
    humanFriendlyMessage: "Plan my trip",
    formName: "form",
    formState: { $pace: "Relaxed", days: { value: 3, componentType: "Slider" } },
  };
  expect(actionMessage(event, 3)).toBe(
    'Plan my trip\n\n```json\n{\n  "$pace": "Relaxed",\n  "days": 3,\n  "context": {\n    "orderId": 42\n  }\n}\n```',
  );
  expect(actionMessage(event, 2)).toBe("Plan my trip");
  expect(actionMessage({ ...event, humanFriendlyMessage: " " }, 3)).toBeUndefined();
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

test("streamed content renders while incomplete and a program with nothing to show holds its place", () => {
  expect(render('root = Stack([TextContent("First"),TextContent("Sec', true)).toContain("First");
  expect(render('root = Stack([first, second])\nfirst = TextContent("Early")', true)).toContain(
    "Early",
  );
  expect(render("root = Unknown(", true)).toContain("Loading view");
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

test("replies pick their library from metadata and rejected source stays between the paragraphs", () => {
  const part = { text: 'Before\n```openui-lang\nroot = Unknown("Blocked")\n```\nAfter' };
  expect(reply(part, { openUi: true })).toMatch(
    /Before[\s\S]*OpenUI source[\s\S]*Blocked[\s\S]*After/,
  );
  expect(reply(part, {})).not.toContain("OpenUI source");
  expect(
    reply(
      { text: 'Intro\n```openui-lang\nroot = Col([Title("Plan", "lg")])\n```\n' },
      { openUi: true, openUiVersion: 3 },
    ),
  ).not.toContain("OpenUI source");
});

test("a repaired program replaces its rejected source", () => {
  const source = 'root = Col([Text(@Format(5, "currency", "EUR", 0))])\n';
  const part = { text: `\`\`\`openui-lang\n${source}\`\`\`` };
  const metadata = { openUi: true, openUiVersion: 3 };
  expect(reply(part, metadata)).toContain("OpenUI source");
  const code = 'root = Col([Text(@Format(5, "currency", 0, "EUR"))])';
  expect(reply(part, { ...metadata, openUiRepairs: [{ source, code }] })).not.toContain(
    "OpenUI source",
  );
  expect(render(source, false, 3)).toContain("OpenUI source");
  expect(render(code, false, 3)).toContain("€5");
});

test("data with capitalized keys renders, also in a reply saved as rejected", () => {
  const code = `root = Col([Title(rows[0].Hotel), Chart("bar", rows, "Hotel", ["Low", "High"])])
rows = [{Hotel: "Motel One", Low: 95, High: 160}, {Hotel: "Platzl", Low: 220, High: 380}]
`;
  const part = { text: `\`\`\`openui-lang\n${code}\`\`\``, rejectedPrograms: [0] };
  const html = reply(part, { openUi: true, openUiVersion: 3 });
  expect(html).toContain("Motel One");
  expect(html).not.toContain("OpenUI source");
});

test("a broken program reads as being fixed until its repair settles, not until the reply ends", () => {
  const metadata = { openUi: true, openUiVersion: 3 };
  const source = "root = Unknown()\n";
  // Closed by its fence, or cut off by the end of the text.
  for (const text of [`\`\`\`openui-lang\n${source}\`\`\``, `\`\`\`openui-lang\n${source}`]) {
    const fixing = reply({ text }, metadata, false, true);
    expect(fixing).toContain("Reply written. Fixing this view");
    expect(fixing).not.toContain("OpenUI source");
    const failed = { ...metadata, openUiRepairs: [{ source, code: source }] };
    const settled = reply({ text }, failed, false, true);
    expect(settled).toContain("OpenUI source");
    expect(settled).not.toContain("Fixing this view");
  }
  const writing = reply({ text: `\`\`\`openui-lang\n${source}\`\`\`\nMore` }, metadata, true);
  expect(writing).toContain("Fixing this view");
  expect(writing).not.toContain("Reply written");
});

test("a live program shows finished statements and holds back the one being written", () => {
  const html = render(
    'root = Col([first, second])\nfirst = Title("Ready", "lg")\nsecond = Grid([Text("Half',
    true,
    3,
  );
  expect(html).toContain("Ready");
  expect(html).not.toContain("Half");
});

test("a fence that is still being typed does not show as a code block", () => {
  const metadata = { openUi: true, openUiVersion: 3 };
  for (const fence of ["`", "```", "```openui", "```openui-la"]) {
    const html = reply({ text: `Intro\n\n${fence}` }, metadata, true);
    expect(html).toContain("Intro");
    expect(html).not.toMatch(/`|openui|<pre/);
  }
  expect(reply({ text: "Intro\n\n```python" }, metadata, true)).toContain("python");
});
