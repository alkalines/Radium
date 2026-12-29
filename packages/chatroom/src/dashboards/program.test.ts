import { expect, test } from "bun:test";

import { dashboardGuide } from "./guide";
import {
  dashboardProgramErrors,
  type DashboardTool,
  patchProgram,
  programSources,
  trialErrors,
} from "./program";
import { parseDashboardCommand } from "./requests";

type Call = { name: string; args: Record<string, unknown> };

function toolbox(results: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const make = (name: string, readOnly: boolean): DashboardTool => ({
    name,
    description: `About ${name}`,
    inputSchema: { type: "object", properties: { state: { type: "string" } } },
    readOnly,
    call: async (args) => {
      calls.push({ name, args });
      const result = results[name];
      if (result instanceof Error) throw result;
      return result ?? { content: [], structuredContent: { items: [] } };
    },
  });
  const tools = [
    make("github.list", true),
    make("github.detail", true),
    make("github.close", false),
  ];
  return { tools, calls };
}

const program = `root = Col([title, filter, rows, closeButton])
title = Title("Issues")
$state = "open"
filter = SegmentedControl($state, ["open", "closed"])
issues = Query("github.list", {state: $state}, {items: []})
rows = Table(["Issue"], @Each(issues.items, "issue", [issue.title]))
close = Mutation("github.close", {state: $state})
closeButton = Button("Close", Action([@Run(close), @Run(issues)]))`;

test("a live program with a filter, a query and a mutation is accepted", () => {
  const { tools } = toolbox();
  expect(dashboardProgramErrors(program, { htmlView: false, tools })).toEqual([]);
  expect(programSources(program)).toEqual(["github.list", "github.close"]);
});

test.each([
  [`root = Col([Table(q.items)])\nq = Query("github.close", {}, {items: []})`, "read-only"],
  [
    `root = Col([Table(q.items)])\nq = Query("github.unknown", {}, {items: []})`,
    "not an available",
  ],
  [`root = Col([Table(q.items)])\nq = Query("worker_bash", {}, {items: []})`, "not an available"],
  [`root = Col([Table(q.items)])\nq = Query("github.list", {}, {items: []}, 30)`, "refresh"],
  [`root = Col([Table(q.items)])\n$t = "github.list"\nq = Query($t, {}, {items: []})`, "in quotes"],
  [`root = Col([Table(Query("github.list").items)])`, "its own statement"],
  [`root = Col([Button("Ask", @ToAssistant("hi"))])`, "ToAssistant"],
  [`root = Col([HtmlView("<p>hi</p>")])`, "HtmlView"],
  [`root = Col([Title(])`, "brackets"],
])("rejects what a dashboard may not do (case %#)", (code, reason) => {
  const { tools } = toolbox();
  expect(dashboardProgramErrors(code, { htmlView: false, tools }).join("\n")).toContain(reason);
});

test("every problem comes back at once", () => {
  const { tools } = toolbox();
  const errors = dashboardProgramErrors(
    `root = Col([Nope(), Table(a.items)])\na = Query("github.close", {}, {items: []})\nb = Query("other.tool", {})`,
    { htmlView: false, tools },
  );
  expect(errors.filter((error) => /Nope|read-only|other\.tool/.test(error))).toHaveLength(3);
});

test("a trial runs each query once with default filters, dependants after what they read", async () => {
  const { tools, calls } = toolbox({
    "github.list": { content: [{ type: "text", text: '{"items":[{"id":7}]}' }] },
  });
  const dependent = `root = Col([Table(detail.items)])
$state = "open"
issues = Query("github.list", {state: $state, since: @AddDays("2026-01-10", -7)}, {items: []})
detail = Query("github.detail", {id: issues.items[0].id}, {items: []})
close = Mutation("github.close", {})`;
  expect(await trialErrors(dependent, tools)).toEqual([]);
  expect(calls).toEqual([
    { name: "github.list", args: { state: "open", since: "2026-01-03" } },
    { name: "github.detail", args: { id: 7 } },
  ]);
});

test("a trial reports each failing query and does not run what waits for it", async () => {
  const { tools, calls } = toolbox({
    "github.list": { content: [{ type: "text", text: "rate limited" }], isError: true },
  });
  const code = `root = Col([Table(detail.items)])
issues = Query("github.list", {}, {items: []})
detail = Query("github.detail", {id: issues.items[0].id}, {items: []})`;
  expect(await trialErrors(code, tools)).toEqual(['Query "github.list" failed: rate limited']);
  expect(calls.map((call) => call.name)).toEqual(["github.list"]);
});

test("a patch changes only what it names and drops what nothing uses", () => {
  const retitled = patchProgram(program, 'title = Title("Open issues")');
  expect(retitled).toBe(program.replace('Title("Issues")', 'Title("Open issues")'));

  const smaller = patchProgram(program, "root = Col([title])");
  expect(smaller).not.toContain("Query(");
  expect(smaller).toContain('title = Title("Issues")');

  for (const patch of ["make it blue", '```openui-lang\ntitle = Title("x")\n```', "title = "]) {
    expect(() => patchProgram(program, patch)).toThrow("changed statements");
  }
  expect(() => patchProgram(program, 'title = Title("Issues")')).toThrow("changes nothing");
});

test("the guide separates query and mutation tools and drops upstream advice that is wrong here", () => {
  const { tools } = toolbox();
  const guide = dashboardGuide({ htmlView: false, tools });
  expect(guide).toMatch(/github\.list\(state\?: string\)\n\s+Query\. About/);
  expect(guide).toMatch(/github\.close\(state\?: string\)\n\s+Mutation\. About/);
  expect(guide).toContain("name = null deletes");
  expect(guide).not.toMatch(
    /refresh interval|refreshInterval|@ToAssistant|mock data|TextContent|FormControl|SelectItem|HtmlView|No MCP server/,
  );
  expect(guide).not.toContain("Every visible filter $binding appears in at least one Query");
});

test("without a read-only source the guide still offers self-contained drafts", () => {
  const { tools } = toolbox();
  for (const available of [[], tools.filter((tool) => !tool.readOnly)]) {
    const guide = dashboardGuide({ htmlView: false, tools: available });
    expect(guide).toContain("proceed directly to create");
    expect(guide).toContain("Do not use Query");
    expect(guide).not.toMatch(/@ToAssistant|instead of drafting|use realistic mock data/);
    if (available.length) expect(guide).toContain("Mutation. About github.close");
    else expect(guide).not.toContain("## Query — Live Data Fetching");
  }
});

test("single quotes keep $ bindings, double quotes and apostrophes intact", () => {
  const source = `root = Col([Text("It's " + $state)])\n$state = "open"`;
  const command = `radium dashboards create --title 'My issues' --program '${source.replaceAll("'", "'\\''")}'`;
  expect(parseDashboardCommand(command)).toEqual({
    operation: "create",
    title: "My issues",
    program: source,
  });
  expect(parseDashboardCommand("radium list")).toBeNull();
  for (const bad of [
    "radium dashboards",
    "radium dashboards share --id abc",
    "radium dashboards get",
    "radium dashboards get --id abc --program x",
    'radium dashboards create --title T --program "root = Text($x)"',
    "radium dashboards list; ls",
  ]) {
    expect(() => parseDashboardCommand(bad)).toThrow();
  }
});
