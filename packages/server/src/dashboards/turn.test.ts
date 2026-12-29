import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import {
  dashboardHandoverAad,
  dashboardMetadataSchema,
  dashboardPromptSchema,
  type OpenedDashboardWire,
} from "contracts/chatroom/dashboards";
import type { CodeModeInteraction } from "contracts/chatroom/tools";
import { fromBase64Url, sealBox, toBase64Url, utf8 } from "radium-crypto";

import type { Ports } from "platform/ports/types";
import { createApp } from "../http/app";
import { getTestServices } from "../test/auth";
import { type ChatTestUser, createKeyedChat, type KeyedTeam, keyedTeam } from "../test/chats";
import { TestDashboard } from "../test/dashboards";
import { startMcpServer, type TestMcpServer } from "../test/mcp";
import { scriptedModel, type ScriptedStep, startScriptedModel } from "../test/scripted-model";

/*
 * Dashboard calls in real turns (`POST /api/chat`): a scripted model, a real MCP server over HTTP,
 * and a browser stand-in that answers prompts through the same procedures the web client uses.
 */

type Chat = Awaited<ReturnType<typeof createKeyedChat>>;

/** Remaining model answers by model slug. */
const scripts = new Map<string, (ScriptedStep | Promise<ScriptedStep>)[]>();
let app: ReturnType<typeof createApp>;
let ports: Ports;
let mcp: TestMcpServer;
let upstream: ReturnType<typeof startScriptedModel>;

beforeAll(async () => {
  app = createApp(getTestServices);
  ports = (await getTestServices()).ports;
  mcp = startMcpServer();
  upstream = startScriptedModel(
    ({ model }) => scripts.get(model)?.shift() ?? { text: "Nothing left to do." },
  );
});

afterAll(() => {
  void mcp.stop();
  void upstream.stop();
});

const PROGRAM = `root = Col([title, rows])
title = Title("Issues")
$state = "open"
issues = Query("tracker.list_issues", {state: $state}, {items: []})
rows = Table(["Issue"], @Each(issues.items, "issue", [issue.title]))`;
const CONTENT = { title: "Issues", program: PROGRAM };
const PATCH = 'title = Title("Open issues")';
const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

async function setup(options: { codeMode: boolean }) {
  const team = await keyedTeam();
  const { owner, workspace } = team;
  const slug = `m-${crypto.randomUUID()}`;
  await owner.caller.gateway.providers.import({
    workspace,
    provider: {
      slug: "p",
      name: "Scripted",
      npm: "@ai-sdk/openai-compatible",
      env: ["API_KEY"],
      api: upstream.url,
    },
    models: [scriptedModel(slug)],
  });
  await owner.caller.gateway.credentials.create({
    workspace,
    provider: "p",
    values: { API_KEY: "sk-test" },
  });
  const server = await owner.caller.tools.createMcpServer({
    workspace,
    name: "Tracker",
    url: mcp.url,
    auth: "none",
  });
  await owner.caller.tools.setDefaults({
    workspace,
    builtinToolSets: ["dashboards", ...(options.codeMode ? ["code_interpreter"] : [])],
    mcpServers: [server.id],
  });
  return { ...team, slug };
}

const user = (text: string): UIMessage => ({
  id: crypto.randomUUID(),
  role: "user",
  parts: [{ type: "text", text }],
});

function turnRequest(
  origin: URL,
  slug: string,
  sender: ChatTestUser,
  chat: Chat,
  input: { messages: UIMessage[]; dashboards?: OpenedDashboardWire[] },
) {
  const body = JSON.stringify({
    id: chat.id,
    model: slug,
    messages: input.messages,
    dashboards: input.dashboards,
    recipientKey: {
      e2eeId: chat.keys.e2eeId,
      epoch: chat.keys.epoch,
      publicKey: toBase64Url(chat.keys.publicKeys.get(chat.keys.epoch)!),
    },
  });
  const headers = new Headers(sender.headers);
  headers.set("content-type", "application/json");
  headers.set("content-length", String(new TextEncoder().encode(body).byteLength));
  return new Request(new URL("/api/chat", origin).href, { method: "POST", headers, body });
}

/** Sends a turn and follows its stream like the browser, reporting each state of the reply. */
async function send(
  setup: KeyedTeam & { slug: string },
  sender: ChatTestUser,
  chat: Chat,
  input: {
    messages: UIMessage[];
    script: ScriptedStep[];
    dashboards?: OpenedDashboardWire[];
    onUpdate?: (reply: UIMessage) => void;
  },
): Promise<UIMessage> {
  scripts.set(setup.slug, [...input.script]);
  const response = await app.fetch(
    turnRequest(new URL("http://localhost"), setup.slug, sender, chat, input),
  );
  const reply = await readReply(response, input.messages.at(-1), input.onUpdate);
  // A resumed stream ends only once the reply was saved (`204`: it already is).
  const resumed = await app.fetch(
    new Request(`http://localhost/api/chat/${chat.id}/stream`, { headers: sender.headers }),
  );
  await resumed.text();
  return reply;
}

async function readReply(
  response: Response,
  tail?: UIMessage,
  onUpdate?: (reply: UIMessage) => void,
  onComment?: () => void,
) {
  if (response.status !== 200) throw new Error(await response.text());
  let rest = "";
  const chunks = response.body!.pipeThrough(new TextDecoderStream()).pipeThrough(
    new TransformStream<string, UIMessageChunk>({
      transform(text, controller) {
        const lines = (rest + text).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("data: {")) controller.enqueue(JSON.parse(line.slice(6)));
          if (line.startsWith(":")) onComment?.();
        }
      },
    }),
  );
  let reply: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: chunks,
    ...(tail?.role === "assistant" ? { message: structuredClone(tail) } : {}),
  })) {
    reply = message;
    onUpdate?.(message);
  }
  return reply!;
}

type ToolPart = {
  type: string;
  state: string;
  output?: unknown;
  errorText?: string;
  approval?: { id: string; requestReason?: string };
};
const toolParts = (reply: UIMessage) =>
  reply.parts.filter((part) => "toolCallId" in part) as unknown as ToolPart[];
const lastTool = (reply: UIMessage) => toolParts(reply).at(-1)!;
const drafts = (reply: UIMessage) =>
  dashboardMetadataSchema.parse(reply.metadata).dashboardDrafts ?? [];

/** The reply after the browser recorded an answer to its pending approval. */
function answered(reply: UIMessage, approved: boolean): UIMessage {
  return {
    ...reply,
    parts: reply.parts.map((part) =>
      "state" in part && part.state === "approval-requested"
        ? { ...part, state: "approval-responded", approval: { ...part.approval, approved } }
        : part,
    ) as UIMessage["parts"],
  };
}

const command = (text: string): ScriptedStep => ({ tool: "radium_bash", args: { command: text } });
const execute = (code: string): ScriptedStep => ({ tool: "execute", args: { code } });
const editCommand = (id: string, patch = PATCH) =>
  command(`radium dashboards edit --id ${id} --patch ${quoted(patch)}`);

/** Answers every Code Mode dashboard prompt of a running reply, as the web client does. */
function answering(
  sender: ChatTestUser,
  chat: Chat,
  setup: KeyedTeam,
  dashboard: TestDashboard,
  answer: "once" | "always" | "deny",
) {
  const asked: CodeModeInteraction[] = [];
  const pending: Promise<unknown>[] = [];
  return {
    asked,
    settled: () => Promise.all(pending),
    onUpdate(reply: UIMessage) {
      for (const part of toolParts(reply)) {
        const calls =
          (part.output as { calls?: { interaction?: CodeModeInteraction }[] })?.calls ?? [];
        for (const { interaction } of calls) {
          if (!interaction || asked.some((entry) => entry.id === interaction.id)) continue;
          asked.push(interaction);
          pending.push(respond(reply.id, interaction));
        }
      }
    },
  };
  async function respond(replyId: string, interaction: CodeModeInteraction) {
    const prompt = interaction.dashboard!;
    await sender.caller.dashboards.answerChat({
      dashboard: prompt.dashboard,
      chatId: chat.id,
      replyId,
      answer,
    });
    const sealed = await sealBox({
      recipientPublicKey: fromBase64Url(prompt.publicKey),
      plaintext: utf8(JSON.stringify(dashboard.opened(CONTENT))),
      pad: "content",
      aad: dashboardHandoverAad({
        workspace: setup.workspace,
        chatId: chat.id,
        dashboard: dashboard.id,
      }),
    });
    const box = toBase64Url(sealed);
    await sender.caller.tools.answerInteraction({
      interaction: interaction.id,
      response:
        answer === "deny"
          ? { kind: "dashboard", allowed: false }
          : { kind: "dashboard", allowed: true, sealed: box },
    });
    // Valkey relays only the box.
    const stored = await ports.kv.command("HGETALL", [`codemode:interaction:${interaction.id}`]);
    expect(JSON.stringify(stored)).not.toContain("tracker.list_issues");
  }
}

async function saved(setup: KeyedTeam, creator: ChatTestUser, chat: Chat) {
  const dashboard = new TestDashboard(setup, creator, { scope: "personal", members: [] });
  const input = await dashboard.createInput(chat.id);
  await creator.caller.dashboards.create({
    ...input,
    content: await dashboard.seal(1, CONTENT, 1),
  });
  dashboard.epoch = 1;
  return dashboard;
}

describe("drafts", () => {
  test("a self-contained dashboard without MCP produces a draft the user can save and reopen", async () => {
    const team = await setup({ codeMode: false });
    const { owner, member, workspace } = team;
    await owner.caller.tools.setDefaults({
      workspace,
      builtinToolSets: ["dashboards"],
      mcpServers: [],
    });
    const chat = await createKeyedChat(team, member, "personal");
    await member.caller.chats.setResponseFormat({ chatId: chat.id, responseFormat: "openui" });
    const program = `root = Col([Input($budget, "Budget", "number"), Title(@Format($budget, "currency"))])
$budget = 1000`;
    const reply = await send(team, member, chat, {
      messages: [user("Make a budget dashboard without external data")],
      script: [
        command("radium dashboards guide"),
        command(`radium dashboards create --title Budget --program ${quoted(program)}`),
        { text: "Use Save to keep it." },
      ],
    });
    expect(toolParts(reply)[0]!.output).toContain("proceed directly to create");
    expect(drafts(reply)).toEqual([
      { id: expect.any(String), title: "Budget", program, sources: [] },
    ]);
    expect(await member.caller.dashboards.list({ workspace })).toEqual([]);

    const draft = drafts(reply)[0]!;
    const dashboard = new TestDashboard(team, member, { scope: "personal", members: [] });
    await member.caller.dashboards.create({
      ...(await dashboard.createInput(chat.id)),
      draftId: draft.id,
      content: await dashboard.seal(1, draft, 1),
    });
    const saved = await member.caller.dashboards.get({ dashboard: dashboard.id });
    expect(await dashboard.open(saved.content!)).toEqual({ title: "Budget", program });
  });

  for (const leave of [false, true]) {
    test(`idle-limited dashboard stream survives a quiet model (sender leaves: ${leave})`, async () => {
      const team = await setup({ codeMode: false });
      const { member, slug } = team;
      const chat = await createKeyedChat(team, member, "personal");
      const gate = Promise.withResolvers<ScriptedStep>();
      scripts.set(slug, [gate.promise, { text: "Done" }]);
      const server = Bun.serve({ port: 0, idleTimeout: 10, fetch: app.fetch });
      try {
        const request = turnRequest(server.url, slug, member, chat, {
          messages: [user("Make a dashboard")],
        });
        const sender = await fetch(request);
        const url = new URL(`/api/chat/${chat.id}/stream`, server.url);
        const resumed = await fetch(url, { headers: member.headers });
        expect(resumed.status).toBe(200);
        const draft = command(
          `radium dashboards create --title Issues --program ${quoted(PROGRAM)}`,
        );
        if (leave) {
          await sender.body!.cancel();
          gate.resolve(draft);
        }
        // Three quiet intervals exceed the socket idle limit. Release the model on actual traffic.
        let comments = 0;
        const reply = await readReply(resumed, undefined, undefined, () => {
          if (++comments === 3) gate.resolve(draft);
        });
        expect(drafts(reply)).toEqual([
          { id: expect.any(String), ...CONTENT, sources: ["tracker.list_issues"] },
        ]);
        if (!leave) expect(drafts(await readReply(sender))).toEqual(drafts(reply));
        const history = await member.caller.chats.messages({ chatId: chat.id });
        expect(history.entries.map((entry) => entry.position)).toEqual([0, 1]);
        expect((await fetch(url, { headers: member.headers })).status).toBe(204);
      } finally {
        gate.resolve({ text: "Stopped" });
        await server.stop(true);
      }
    }, 30000);
  }

  test("one Code Mode program reads data and drafts; nothing exists until the person saves", async () => {
    const team = await setup({ codeMode: true });
    const { member, workspace } = team;
    const chat = await createKeyedChat(team, member, "personal");
    const reply = await send(team, member, chat, {
      messages: [user("Make a dashboard")],
      script: [
        execute(`const sample = await tools.tracker.list_issues({});
          const draft = await tools.dashboards.create({ title: "Issues", program: ${JSON.stringify(PROGRAM)} });
          return { seen: sample.items.length, saved: draft.saved, note: draft.note };`),
        { text: "Done" },
      ],
    });
    expect(lastTool(reply).output).toMatchObject({
      output: expect.stringContaining("only they can save it"),
    });
    expect(drafts(reply)).toEqual([
      { id: expect.any(String), ...CONTENT, sources: ["tracker.list_issues"] },
    ]);
    expect(await member.caller.dashboards.list({ workspace })).toEqual([]);
    const names = upstream.requests.at(-1)!.tools?.map((entry) => entry.function.name) ?? [];
    expect(names).toContain("radium_bash");
    // The component reference is not part of a turn that never asked for it.
    expect(JSON.stringify(upstream.requests.at(-1)!.messages)).not.toContain(
      "## Query — Live Data Fetching",
    );
  });

  test("the virtual command drafts the same, and a refused program is repaired in the same reply", async () => {
    const team = await setup({ codeMode: false });
    const { member } = team;
    const chat = await createKeyedChat(team, member, "personal");
    const bad = PROGRAM.replace("tracker.list_issues", "tracker.close_issue");
    const failing = PROGRAM.replace("tracker.list_issues", "tracker.broken");
    const create = (program: string) =>
      command(`radium dashboards create --title Issues --program ${quoted(program)}`);
    const reply = await send(team, member, chat, {
      messages: [user("Make a dashboard")],
      script: [create(bad), create(failing), create(PROGRAM), { text: "Done" }],
    });
    const [first, second, third] = toolParts(reply);
    expect(first!.errorText).toContain("not marked read-only");
    expect(second!.errorText).toContain("tracker offline");
    expect(third!.output).toMatchObject({ saved: false });
    expect(drafts(reply)).toMatchObject([CONTENT]);
    expect(mcp.calls.some((call) => call.name === "close_issue")).toBe(false);

    // A later reply edits the draft without permission; it keeps its id.
    const { id } = drafts(reply)[0]!;
    const next = await send(team, member, chat, {
      messages: [user("Make a dashboard"), reply, user("Retitle it")],
      script: [editCommand(id), { text: "Done" }],
    });
    expect(lastTool(next).state).toBe("output-available");
    expect(drafts(next)).toMatchObject([
      { id, program: PROGRAM.replace('Title("Issues")', 'Title("Open issues")') },
    ]);
  });

  test("the guide lists MCP tools by what they may do and no Worker tool", async () => {
    const team = await setup({ codeMode: false });
    const chat = await createKeyedChat(team, team.owner, "personal");
    const reply = await send(team, team.owner, chat, {
      messages: [user("How?")],
      script: [command("radium dashboards guide"), command("radium list"), { text: "Done" }],
    });
    const [guide, connectors] = toolParts(reply);
    expect(guide!.output).toMatch(/tracker\.list_issues\(.*\)\n\s+Query\./);
    expect(guide!.output).toMatch(/tracker\.close_issue\(.*\)\n\s+Mutation\./);
    expect(guide!.output).toMatch(/tracker\.unmarked\(.*\)\n\s+Mutation\./);
    expect(guide!.output).not.toContain("worker_");
    expect(connectors!.errorText).toContain("Only radium dashboards commands");
  });
});

describe("saved dashboards by virtual command", () => {
  test("the reply pauses for the first edit, runs it once allowed, and asks again next time", async () => {
    const team = await setup({ codeMode: false });
    const { member } = team;
    const chat = await createKeyedChat(team, member, "personal");
    const dashboard = await saved(team, member, chat);
    const question = user("Change it");
    const paused = await send(team, member, chat, {
      messages: [question],
      script: [editCommand(dashboard.id)],
    });
    const pending = lastTool(paused);
    expect(pending.state).toBe("approval-requested");
    expect(dashboardPromptSchema.parse(JSON.parse(pending.approval!.requestReason!))).toEqual({
      dashboard: dashboard.id,
      action: "change",
    });
    const target = { dashboard: dashboard.id };
    expect((await member.caller.dashboards.get(target)).revision).toBe(1);

    await member.caller.dashboards.answerChat({
      ...target,
      chatId: chat.id,
      replyId: paused.id,
      answer: "once",
    });
    const done = await send(team, member, chat, {
      messages: [question, answered(paused, true)],
      dashboards: [dashboard.opened(CONTENT)],
      // The same reply reads and edits again after the one prompt.
      script: [
        command(`radium dashboards get --id ${dashboard.id}`),
        editCommand(dashboard.id, 'title = Title("Third")'),
        { text: "Done" },
      ],
    });
    expect(toolParts(done).map((part) => part.state)).toEqual([
      "output-available",
      "output-available",
      "output-available",
    ]);
    expect(dashboardMetadataSchema.parse(done.metadata).dashboardEdits).toEqual([
      { dashboard: dashboard.id, title: "Issues", revision: 3 },
    ]);
    const latest = await member.caller.dashboards.get(target);
    expect((await dashboard.open(latest.content!)).program).toBe(
      PROGRAM.replace('Title("Issues")', 'Title("Third")'),
    );
    expect((await member.caller.dashboards.history(target)).entries[0]).toMatchObject({
      action: "edit",
      user: { id: member.id },
      chat: { id: chat.id, canOpen: true },
    });

    const again = await send(team, member, chat, {
      messages: [question, done, user("Once more")],
      script: [editCommand(dashboard.id)],
    });
    expect(lastTool(again).state).toBe("approval-requested");
  });

  test("an approval without a stored permission, a denial and a lock change nothing", async () => {
    const team = await setup({ codeMode: false });
    const { member } = team;
    const chat = await createKeyedChat(team, member, "personal");
    const dashboard = await saved(team, member, chat);
    const target = { dashboard: dashboard.id };
    const question = user("Change it");
    const paused = await send(team, member, chat, {
      messages: [question],
      script: [editCommand(dashboard.id)],
    });
    // The history claims approval, but nobody answered through the server.
    const forged = await send(team, member, chat, {
      messages: [question, answered(paused, true)],
      dashboards: [dashboard.opened(CONTENT)],
      script: [{ text: "Done" }],
    });
    expect(lastTool(forged).state).not.toBe("output-available");

    await member.caller.dashboards.answerChat({
      ...target,
      chatId: chat.id,
      replyId: paused.id,
      answer: "deny",
    });
    const denied = await send(team, member, chat, {
      messages: [question, answered(paused, false)],
      dashboards: [dashboard.opened(CONTENT)],
      script: [editCommand(dashboard.id), { text: "Done" }],
    });
    // The second attempt in the same reply fails without another prompt.
    expect(lastTool(denied).errorText).toContain("did not allow");

    await member.caller.dashboards.setLocked({ ...target, locked: true });
    const locked = await send(team, member, chat, {
      messages: [user("Change it")],
      dashboards: [dashboard.opened(CONTENT)],
      script: [editCommand(dashboard.id), { text: "Done" }],
    });
    expect(lastTool(locked).errorText).toContain("locked");
    // The model answered after the refusal, so the reply itself did not fail.
    expect((await member.caller.chats.get({ chatId: chat.id })).interruption).toBeNull();
    expect((await member.caller.dashboards.get(target)).revision).toBe(1);
  });

  test("someone who does not manage it gets no prompt and no sign that it exists", async () => {
    const team = await setup({ codeMode: false });
    const { member, other } = team;
    const chat = await createKeyedChat(team, member, "workspace");
    const dashboard = await saved(team, member, chat);
    const reply = await send(team, other, chat, {
      messages: [user("Change it")],
      dashboards: [dashboard.opened(CONTENT)],
      script: [editCommand(dashboard.id), editCommand("made-up"), { text: "Done" }],
    });
    const [real, fake] = toolParts(reply);
    expect(real!.errorText).toBe(fake!.errorText!);
    expect(real!.errorText).toContain("Dashboard not found");
  });

  test("two chats editing from the same revision: the first is saved, the second is told", async () => {
    const team = await setup({ codeMode: false });
    const { member } = team;
    const chats = [
      await createKeyedChat(team, member, "personal"),
      await createKeyedChat(team, member, "personal"),
    ];
    const dashboard = await saved(team, member, chats[0]!);
    const opened = [dashboard.opened(CONTENT)];
    const replies: UIMessage[] = [];
    for (const chat of chats) {
      await member.caller.dashboards.answerChat({
        dashboard: dashboard.id,
        chatId: chat.id,
        replyId: "any",
        answer: "always",
      });
      replies.push(
        await send(team, member, chat, {
          messages: [user("Change it")],
          dashboards: opened,
          script: [editCommand(dashboard.id), { text: "Done" }],
        }),
      );
    }
    expect(lastTool(replies[0]!).output).toMatchObject({ revision: 2, saved: true });
    expect(lastTool(replies[1]!).errorText).toContain("changed in the meantime");
    expect((await member.caller.dashboards.get({ dashboard: dashboard.id })).revision).toBe(2);
  });
});

describe("saved dashboards from Code Mode", () => {
  test("the program waits at the edit with its data, and one answer covers parallel calls", async () => {
    const team = await setup({ codeMode: true });
    const { member } = team;
    const chat = await createKeyedChat(team, member, "personal");
    const dashboard = await saved(team, member, chat);
    const browser = answering(member, chat, team, dashboard, "once");
    const reply = await send(team, member, chat, {
      messages: [user("Change it")],
      onUpdate: browser.onUpdate,
      script: [
        execute(`const data = await tools.tracker.list_issues({ state: "open" });
          const id = ${JSON.stringify(dashboard.id)};
          const [read] = await Promise.all([tools.dashboards.get({ id }), tools.dashboards.get({ id })]);
          const edit = await tools.radium_bash({ command: ${JSON.stringify(`radium dashboards edit --id ${dashboard.id} --patch ${quoted(PATCH)}`)} });
          return [data.items.length > 0, read.title, edit.revision];`),
        { text: "Done" },
      ],
    });
    await browser.settled();
    expect(browser.asked).toHaveLength(1);
    expect(browser.asked[0]).toMatchObject({ kind: "dashboard", dashboard: { action: "read" } });
    expect(JSON.parse((lastTool(reply).output as { output: string }).output)).toEqual([
      true,
      "Issues",
      2,
    ]);
  });

  test("a denied call rejects inside the program, which can go on", async () => {
    const team = await setup({ codeMode: true });
    const { member } = team;
    const chat = await createKeyedChat(team, member, "personal");
    const dashboard = await saved(team, member, chat);
    const browser = answering(member, chat, team, dashboard, "deny");
    const id = JSON.stringify(dashboard.id);
    const reply = await send(team, member, chat, {
      messages: [user("Read it")],
      onUpdate: browser.onUpdate,
      script: [
        execute(`const seen = [];
          for (const attempt of [1, 2]) {
            try { await tools.dashboards.get({ id: ${id} }) } catch (error) { seen.push(error.message) }
          }
          return seen.join(" | ");`),
        { text: "Done" },
      ],
    });
    await browser.settled();
    expect(browser.asked).toHaveLength(1);
    expect((lastTool(reply).output as { output: string }).output).toMatch(
      /denied this tool call\. \| .*did not allow/,
    );
  });
});
