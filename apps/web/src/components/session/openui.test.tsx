import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActionEvent } from "@openuidev/react-lang";
import { AssistantText, HtmlViewsAllowed, type Program } from "./openui";
import OpenUiRenderer, { actionMessage } from "./openui-renderer";
import { proxiedImageSrc } from "./openui-intelligent";
import { chatroomIntelligentLibrary, chatroomLibrary } from "../../../scripts/generate-openui";
import spec from "../../../../../packages/chatroom/src/tools/openui-spec.json";
import intelligentSpec from "../../../../../packages/chatroom/src/tools/openui-intelligent-spec.json";

function render(
  code: string,
  streaming = false,
  version: Program["version"] = 2,
  htmlView = false,
) {
  return renderToStaticMarkup(<OpenUiRenderer program={{ code, streaming, version, htmlView }} />);
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "location");
});

test("the exported Chatroom schemas match the active libraries", () => {
  expect(chatroomLibrary()).toEqual(spec);
  expect(JSON.parse(JSON.stringify(chatroomIntelligentLibrary()))).toEqual(intelligentSpec);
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
      <OpenUiRenderer program={{ code, streaming: false, version: 3, htmlView: true }} />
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

test("replies pick their library from metadata and rejected source stays between the paragraphs", () => {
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
  const current = renderToStaticMarkup(
    <AssistantText
      part={{ text: 'Intro\n```openui-lang\nroot = Col([Title("Plan", "lg")])\n```\n' }}
      metadata={{ openUi: true, openUiVersion: 3 }}
      live={false}
    />,
  );
  expect(current).not.toContain("OpenUI source");
});
