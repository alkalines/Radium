import { expect, test } from "bun:test";
import { createLibrary, createParser, defineComponent } from "@openuidev/lang-core";
import { openUiComponents } from "./openui-components";
import spec from "./openui-spec.json";
import { rejectedPrograms, validateOpenUi } from "./openui-validation";
import { inlineBlocks } from "./openui-blocks";
import { openUiPrompt } from "./openui-prompt";
import { chatSystemPrompt } from "../chats/system-prompt";

test("the default prompt stays byte-identical and opt-in signatures follow Code Mode", () => {
  expect(
    new Bun.CryptoHasher("sha256")
      .update(chatSystemPrompt({ openUi: openUiPrompt(["question"]) }))
      .digest("hex"),
  ).toBe("d7f9887a89a9f08733fc91ea5bfb491ddaf8411c7bbd1bef1204c9e2dd540b59");
  const prompt = chatSystemPrompt({ codeMode: "Code Mode", openUi: openUiPrompt(["openui"]) });
  expect(prompt).toContain("Code Mode\n\n# OpenUI");
  for (const name of Object.keys(spec.components)) expect(prompt).toContain(`\n${name}(`);
  expect(prompt).not.toMatch(
    /@OpenUrl|@Run|Query\(|Mutation\(|HtmlArtifact|Image|MarkDownRenderer|render_ui|ENTIRE response|Root\(|ONLY the changed/,
  );
  expect(prompt).toContain("## Hoisting");
  const examples = inlineBlocks(prompt).filter((block) => block.kind === "program");
  expect(examples).toHaveLength(3);
  expect(rejectedPrograms(prompt)).toEqual([]);
});

test("only top-level fences split Markdown, preserving source and rejecting individual blocks", () => {
  const example = "````markdown\n```openui-lang\nroot = Unknown()\n```\n````\n";
  const valid = '```openui-lang\r\nroot = TextContent("Ready")\r\n```\r\n';
  const bad = '```openui\nroot = Query("data")\n```\n';
  const partial = '```openui-lang\nroot = Text("Incomplete")';
  const text = example + valid + "More\n" + bad + partial;
  expect(inlineBlocks(text)).toMatchObject([
    { kind: "markdown", text: example },
    { kind: "program", code: 'root = TextContent("Ready")\r\n', closed: true },
    { kind: "markdown", text: "More\n" },
    { kind: "program", closed: true },
    { kind: "program", closed: false },
  ]);
  expect(rejectedPrograms(text)).toEqual([text.indexOf(bad), text.indexOf(partial)]);
});

test("every component example is accepted and resolves to its own component", () => {
  const library = createLibrary({
    components: Object.entries(openUiComponents).map(([name, spec]) =>
      defineComponent({ name, ...spec, component: null }),
    ),
  });
  const parser = createParser(library.toJSONSchema());
  for (const [name, spec] of Object.entries(openUiComponents)) {
    const code = `root = ${spec.example}`;
    expect(validateOpenUi(code, false, 1)).toEqual({ ok: true });
    const result = parser.parse(code);
    expect(result.meta.errors).toEqual([]);
    expect(result.root?.typeName).toBe(name);
  }
});

test("OpenUI validates nested references and treats quoted calls as text", () => {
  expect(validateOpenUi('root = Card([item])\nitem = TextContent("@OpenUrl()")')).toEqual({
    ok: true,
  });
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
])("OpenUI rejects unsupported source (case %#)", (code, reason) => {
  expect(validateOpenUi(code)).toEqual({ ok: false, errors: [expect.stringContaining(reason)] });
});
