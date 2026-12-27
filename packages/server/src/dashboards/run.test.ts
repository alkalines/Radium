import { afterAll, beforeAll, expect, test } from "bun:test";

import type { Ports } from "platform/ports/types";
import { RATE_LIMITS, takeRateLimit } from "platform/rate-limit/limits";
import { getTestServices } from "../test/auth";
import { type ChatTestUser, createKeyedChat, keyedTeam } from "../test/chats";
import { TestDashboard } from "../test/dashboards";
import { startMcpServer, type TestMcpServer } from "../test/mcp";

let ports: Ports;
let mcp: TestMcpServer;

beforeAll(async () => {
  ports = (await getTestServices()).ports;
  mcp = startMcpServer();
});
afterAll(() => void mcp.stop());

/** A Workspace dashboard of `member` in a workspace with the tracker server. */
async function setup() {
  const team = await keyedTeam();
  const { owner, member, workspace } = team;
  await owner.caller.tools.createMcpServer({
    workspace,
    name: "Tracker",
    url: mcp.url,
    auth: "none",
  });
  const chat = await createKeyedChat(team, member, "personal");
  const audience = { scope: "workspace" as const, members: [] };
  const dashboard = await new TestDashboard(team, member, audience).create(chat.id);
  const call = (tool: string, args: Record<string, unknown> = {}, server = "tracker") => ({
    server,
    tool,
    args,
  });
  const query = (user: ChatTestUser, ...input: Parameters<typeof call>) =>
    user.caller.dashboards.run({
      dashboard: dashboard.id,
      call: { kind: "query", ...call(...input) },
    });
  mcp.calls.length = 0;
  return { ...team, dashboard, call, query };
}

test("a viewer's query runs live and returns structured content or parsed text", async () => {
  const { other, query } = await setup();
  expect(await query(other, "list_issues", { state: "closed" })).toMatchObject({
    data: { items: [{ id: 3 }] },
  });
  expect(await query(other, "count_issues")).toEqual({ data: { total: 3 } });
  await expect(query(other, "broken")).rejects.toMatchObject({
    code: "BAD_GATEWAY",
    message: "tracker offline",
  });
});

test("tampered queries are refused, foreign servers without contacting any tool", async () => {
  const { owner, other, stranger, query, workspace } = await setup();
  // Another workspace's server, reachable but not this workspace's.
  const { id: foreign } = await owner.caller.workspaces.create();
  await owner.caller.tools.createMcpServer({
    workspace: foreign,
    name: "Elsewhere",
    url: mcp.url,
    auth: "none",
  });
  for (const [attempt, code] of [
    [() => query(other, "close_issue", { id: 1 }), "FORBIDDEN"],
    [() => query(other, "unmarked"), "FORBIDDEN"],
    [() => query(other, "missing"), "NOT_FOUND"],
    [() => query(other, "list_issues", {}, "elsewhere"), "NOT_FOUND"],
    [() => query(other, "worker_bash", {}, "worker"), "NOT_FOUND"],
    [() => query(stranger, "list_issues"), "NOT_FOUND"],
  ] as const) {
    await expect(attempt()).rejects.toMatchObject({ code });
  }
  expect(mcp.calls).toEqual([]);

  // A server that is down says so without revealing its address to a member.
  await owner.caller.tools.createMcpServer({
    workspace,
    name: "Down",
    url: "http://127.0.0.1:9/secret-path",
    auth: "none",
  });
  await expect(query(other, "anything", {}, "down")).rejects.toMatchObject({
    message: "The MCP server could not be reached.",
  });
});

test("nothing runs while the dashboard is off, for its managers either", async () => {
  const { member, other, dashboard, query, call } = await setup();
  await member.caller.dashboards.setEnabled({ dashboard: dashboard.id, enabled: false });
  for (const user of [member, other]) {
    await expect(query(user, "list_issues")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      user.caller.dashboards.approve({ dashboard: dashboard.id, call: call("close_issue") }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  }
  expect(mcp.calls).toEqual([]);
});

test("a viewer has a cap on running calls and a rate limit, apart from other viewers", async () => {
  const { member, other, query } = await setup();
  const gate = Promise.withResolvers<void>();
  mcp.hold.until = gate.promise;
  // Six of eight calls hold the viewer's places, so exactly two are refused while they run.
  const refusals: unknown[] = [];
  const twoRefused = Promise.withResolvers<void>();
  const running = Promise.all(
    Array.from({ length: 8 }, () =>
      query(other, "list_issues").then(
        () => "ran",
        (error: unknown) => {
          if (refusals.push(error) === 2) twoRefused.resolve();
          return "refused";
        },
      ),
    ),
  );
  const elsewhere = query(member, "list_issues");
  await twoRefused.promise;
  gate.resolve();
  mcp.hold.until = undefined;
  expect((await running).filter((outcome) => outcome === "ran")).toHaveLength(6);
  for (const refusal of refusals) expect(refusal).toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await elsewhere;
  // Finished calls give their place back.
  await query(other, "list_issues");

  const { rate } = RATE_LIMITS.dashboardRun;
  for (let taken = 0; taken < rate; taken++) {
    if (!(await takeRateLimit(ports.kv, "dashboardRun", other.id)).ok) break;
  }
  await expect(query(other, "list_issues")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await query(member, "list_issues");
});

test("a mutation runs once, only as its viewer approved it", async () => {
  const { member, other, dashboard, call } = await setup();
  const target = { dashboard: dashboard.id };
  const close = call("close_issue", { id: 2, note: "done" });
  const mutate = (user: ChatTestUser, approval: string, what = close) =>
    user.caller.dashboards.run({ ...target, call: { kind: "mutation", ...what, approval } });

  await expect(mutate(other, "never-approved")).rejects.toMatchObject({ code: "FORBIDDEN" });

  // Changed arguments, another tool and another person each spend the token without running.
  for (const [user, what] of [
    [other, call("close_issue", { id: 1 })],
    [other, call("unmarked", close.args)],
    [member, close],
  ] as const) {
    const { approval } = await other.caller.dashboards.approve({ ...target, call: close });
    await expect(mutate(user, approval, what)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(mutate(other, approval)).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  expect(mcp.calls).toEqual([]);

  const { approval } = await other.caller.dashboards.approve({ ...target, call: close });
  // Key order does not matter; the content does.
  const reordered = { ...close, args: { note: "done", id: 2 } };
  expect(await mutate(other, approval, reordered)).toEqual({ data: { closed: true } });
  await expect(mutate(other, approval)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(mcp.calls).toEqual([{ name: "close_issue", args: { note: "done", id: 2 } }]);
});
