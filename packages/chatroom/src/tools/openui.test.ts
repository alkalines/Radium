import { expect, test } from "bun:test";
import { createLibrary, createParser, defineComponent } from "@openuidev/lang-core";
import { openUiComponents } from "./openui-components";
import intelligent from "./openui-intelligent-spec.json";
import { programErrors } from "./openui-repair";
import { validateOpenUi } from "./openui-validation";
import { inlineBlocks } from "./openui-blocks";
import { openUiPrompt } from "./openui-prompt";
import { chatSystemPrompt } from "../chats/system-prompt";

test("the default prompt stays byte-identical and Rich UI guidance follows the orientation", () => {
  expect(new Bun.CryptoHasher("sha256").update(chatSystemPrompt({})).digest("hex")).toBe(
    "d7f9887a89a9f08733fc91ea5bfb491ddaf8411c7bbd1bef1204c9e2dd540b59",
  );
  const openUi = openUiPrompt({ htmlView: false });
  const prompt = chatSystemPrompt({ codeMode: "Code Mode", openUi });
  expect(prompt).toContain(`\n\n# Rich UI`);
  expect(prompt).toContain(`${openUi}\n\nCode Mode`);
  expect(prompt).toContain("call guide, then create with the complete program");
  expect(prompt).not.toContain("form, dashboard or anything visual, render it directly");
  for (const name of Object.keys(intelligent.spec.components)) {
    if (name !== "HtmlView") expect(openUi).toContain(`\n${name}(`);
  }
  expect(openUi).not.toMatch(/HtmlView|@Run|Query\(|Mutation\(|ONLY the changed|Inline Mode/);
  expect(openUi).toContain("## Hoisting");
  expect(openUiPrompt({ htmlView: true })).toContain("\nHtmlView(");
});

test("every library example validates as a version 3 program", () => {
  expect(intelligent.promptOptions.examples.length).toBeGreaterThan(0);
  for (const example of intelligent.promptOptions.examples) {
    // Each example opens with a one-line caption, then the program.
    const program = example.slice(example.indexOf("\n\n") + 2);
    expect(validateOpenUi(program, { version: 3 })).toEqual({ ok: true });
  }
});

test("only top-level fences split Markdown, preserving source and individual blocks", () => {
  const example = "````markdown\n```openui-lang\nroot = Unknown()\n```\n````\n";
  const valid = '```openui-lang\r\nroot = Text("Ready")\r\n```\r\n';
  const bad = '```openui\nroot = Query("data")\n```\n';
  const partial = '```openui-lang\nroot = Text("Incomplete")';
  const text = example + valid + "More\n" + bad + partial;
  expect(inlineBlocks(text)).toMatchObject([
    { kind: "markdown", text: example },
    { kind: "program", code: 'root = Text("Ready")\r\n', closed: true },
    { kind: "markdown", text: "More\n" },
    { kind: "program", closed: true },
    { kind: "program", closed: false },
  ]);
});

test("every original component example is accepted and resolves to its own component", () => {
  const library = createLibrary({
    components: Object.entries(openUiComponents).map(([name, spec]) =>
      defineComponent({ name, ...spec, component: null }),
    ),
  });
  const parser = createParser(library.toJSONSchema());
  for (const [name, spec] of Object.entries(openUiComponents)) {
    const code = `root = ${spec.example}`;
    expect(validateOpenUi(code, { version: 1 })).toEqual({ ok: true });
    const result = parser.parse(code);
    expect(result.meta.errors).toEqual([]);
    expect(result.root?.typeName).toBe(name);
  }
});

test("OpenUI validates nested references and treats quoted calls as text", () => {
  expect(
    validateOpenUi('root = Card([item])\nitem = TextContent("@OpenUrl()")', { version: 2 }),
  ).toEqual({ ok: true });
});

test.each([
  ["root = Card([Unknown()])", "Unknown"],
  ['root = TextContent("ok")\nunused = Query("secret")', "Query"],
  ['root = Stack([Image("photo","https://example.org")])', "Image"],
  ['root = MarkDownRenderer("hello")', "MarkDownRenderer"],
  ['root = Input("value","Value","password")', "input type"],
  ['root = Input("value","Value","text",{pattern:"x"})', "validation rules"],
  ['root = Button("Go")', "action"],
  ['root = Mutation("post")', "Mutation"],
  ['root = HtmlArtifact("x")', "HtmlArtifact"],
  ['root = Button("Go", @OpenUrl("https://example.org"))', "OpenUrl"],
  ['root = Button("Go", @Run(task))', "Run"],
  ["root = TextContent(@Invented(1))", "Invented"],
  ['other = TextContent("hello")', "root"],
  ['root = Text("unfinished', "brackets"],
  ["root = Card([root])", "Circular"],
  [`root = Text("${"é".repeat(16384)}")`, "32 KiB"],
])("version 2 rejects unsupported source (case %#)", (code, reason) => {
  expect(validateOpenUi(code, { version: 2 })).toEqual({
    ok: false,
    errors: [expect.stringContaining(reason)],
  });
});

test.each([
  'root = Col([Image("https://example.org/a.jpg", "A tower")])',
  'root = Col([Button("Read", Action([@OpenUrl("https://example.org"), @ToAssistant("Summarize it")]))])',
  'root = Col([Form([Input($email, "Email", "text", null, {required: true, email: true}), Button("Send", @ToAssistant("Subscribe me"))])])\n$email = ""',
  'root = Col([Text(@Format(@Sum([1, 2]), "currency", 2, "EUR"))])',
  'root = Col([YouTube("dQw4w9WgXcQ")])',
  'root = Col([Chart("bar", rows, "Hotel", ["Low"]), Text(rows[0].Hotel)])\nrows = [{Hotel: "Platzl", Low: 220}]',
])("version 3 accepts Intelligent UI programs (case %#)", (code) => {
  expect(validateOpenUi(code, { version: 3 })).toEqual({ ok: true });
});

test.each([
  ['root = Col([HtmlView("<p>hi</p>")])', "HtmlView"],
  ['root = Col([Text("ok")])\nunused = Query("secret")', "Query"],
  ['root = Col([Button("Go", @Run(task))])', "Run"],
  ['root = Mutation("post")', "Mutation"],
  ["root = Col([Text(@Invented(1))])", "Invented"],
  ['root = Col([TextContent("old")])', "TextContent"],
  // Calls the parser would drop, or that sit where data keys are allowed.
  ['root = Col([Text("ok")])\nunused = 1 Query("secret")', "Query"],
  ['root = Col([Text("ok")])\nunused = {Query("secret"): 1}', "Query"],
  ['root = Col([Text("ok")])\nunused = row.Query("secret")', "Query"],
  ["root = Col([Missing])", "Missing"],
])("version 3 rejects unsupported source (case %#)", (code, reason) => {
  expect(validateOpenUi(code, { version: 3 })).toEqual({
    ok: false,
    errors: [expect.stringContaining(reason)],
  });
});

test("HtmlView validates only when the turn allowed it", () => {
  const code = 'root = Col([HtmlView("<canvas></canvas>", 240, "Game")])';
  expect(validateOpenUi(code, { version: 3, htmlView: true })).toEqual({ ok: true });
  expect(programErrors(code, { htmlView: false })).not.toEqual([]);
  expect(programErrors(code, { htmlView: true })).toEqual([]);
});
