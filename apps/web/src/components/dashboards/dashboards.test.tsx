import { describe, expect, test } from "bun:test";
import { createParser, dataSources } from "@openuidev/lang-core";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { UIMessage } from "ai";
import { renderToStaticMarkup } from "react-dom/server";

import { getPendingApprovals } from "@/components/session/message-parts";
import { DraftCardView } from "./dashboard-cards";
import { dashboardLibrary, failedComponents } from "./dashboard-library";
import { dashboardPromptOf } from "./permission-prompt";

const draft = {
  id: "draft",
  title: "Open incidents",
  program: 'root = Text("1")',
  sources: ["github.list_issues"],
};
const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory(),
});

function card(props: Partial<Parameters<typeof DraftCardView>[0]>) {
  return renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <DraftCardView
        draft={draft}
        saved={null}
        audience={{ scope: "personal", members: [] }}
        people={[]}
        isSaving={false}
        isUnlocked
        onAudienceChange={() => {}}
        onSave={() => {}}
        {...props}
      />
    </RouterContextProvider>,
  );
}
const saveButton = (html: string) => /<button[^>]*Save dashboard[^>]*>/.exec(html)?.[0];

describe("draft card", () => {
  test("offers Save with a Personal audience and shows where its data comes from", () => {
    const html = card({});
    expect(html).toContain("Open incidents");
    expect(html).toContain("github.list_issues");
    expect(html).toContain("Audience: Personal");
    expect(saveButton(html)).not.toContain("disabled=");
    expect(html).not.toContain("Open</a>");
  });

  test("becomes a link once saved", () => {
    const html = card({ saved: "dash1" });
    expect(html).toContain('href="/dashboards/dash1"');
    expect(saveButton(html)).toBeUndefined();
  });

  test("cannot save while saving, on a locked device, or before it knows whether it is saved", () => {
    for (const props of [{ isSaving: true }, { isUnlocked: false }, { saved: undefined }]) {
      expect(saveButton(card(props))).toContain("disabled=");
    }
  });
});

test("only components that read a failed query show its error", () => {
  const program = `root = Col([Title("Work", "xl"), count, Row([broken]), list])
count = Badge(@Count(issues.rows) + " open", "info")
issues = Query("github.list_issues", {}, {rows: []})
sales = Query("shop.sales", {}, {rows: []})
rows = @Filter(sales.rows, "region", "==", "EU")
broken = Chart("bar", rows, "month", ["total"])
list = Col([Title("Sales", "md"), @Each(sales.rows, "sale", Badge(sale.month, "info"))])`;
  const result = createParser(dashboardLibrary.toJSONSchema()).parse(program);
  const failures = failedComponents(dataSources(result)!.components, [
    { statementId: "sales", message: "The tool took too long." },
  ]);
  expect(failures.get("broken")).toEqual({
    messages: ["The tool took too long."],
    hasChildren: false,
  });
  // The list keeps its title; only its rows are missing.
  expect(failures.get("list")?.hasChildren).toBe(true);
  expect([...failures.keys()].filter((id) => id === "root" || id === "count")).toEqual([]);
});

describe("dashboard prompts", () => {
  const prompt = { dashboard: "dash1", action: "change" };
  const waiting = (part: object): UIMessage[] => [
    { id: "reply", role: "assistant", parts: [part as UIMessage["parts"][number]] },
  ];

  test("a virtual command and a Code Mode call ask about the dashboard the server resolved", () => {
    const [command] = getPendingApprovals(
      waiting({
        type: "tool-radium_bash",
        toolCallId: "call",
        state: "approval-requested",
        input: { command: "radium dashboards edit --id other" },
        approval: { id: "approval", requestReason: JSON.stringify(prompt) },
      }),
    );
    expect(dashboardPromptOf(command!)).toEqual(prompt as never);

    const interaction = {
      id: "interaction",
      kind: "dashboard",
      expiresAt: 1,
      dashboard: { ...prompt, publicKey: "key" },
    };
    const [inner] = getPendingApprovals(
      waiting({
        type: "tool-execute",
        toolCallId: "call",
        state: "output-available",
        preliminary: true,
        input: {},
        output: {
          output: "",
          calls: [{ id: "inner", tool: "dashboards.edit", status: "awaiting", interaction }],
        },
      }),
    );
    expect(dashboardPromptOf(inner!)).toMatchObject(prompt);
  });

  test("other approvals keep their own prompt", () => {
    const [bash] = getPendingApprovals(
      waiting({
        type: "tool-worker_bash",
        toolCallId: "call",
        state: "approval-requested",
        input: { command: "ls" },
        approval: { id: "approval", requestReason: JSON.stringify(prompt) },
      }),
    );
    expect(dashboardPromptOf(bash!)).toBeUndefined();
  });
});
