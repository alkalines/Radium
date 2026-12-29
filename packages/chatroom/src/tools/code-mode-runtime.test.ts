import { expect, setSystemTime, test } from "bun:test";
import { tool, type ToolSet } from "ai";
import type { CodeModeInteractionResponse, CodeModeOutput } from "contracts/chatroom/tools";
import { QUESTION_TOOL_ID } from "contracts/chatroom/tools";
import { z } from "zod";
import {
  createCodeMode,
  type CodeModeInteractions,
  type CodeModeInventory,
} from "./code-mode-runtime";
import { buildSessionTools } from "./session-tools";
import { radiumTools, parseCommand, scopedConnectors } from "./radium";
import { virtualCommand } from "contracts/gateway/playground";
import { TurnInstructions } from "../chats/instructions";

/**
 * Interactions answered with `answer` from poll number `answerOnPoll` on (the runtime polls once
 * a second after the first unanswered poll), recording what was opened and closed.
 */
function answeringWith(answer: CodeModeInteractionResponse | null, answerOnPoll = 1) {
  const opened: string[] = [];
  const closed: string[] = [];
  let polls = 0;
  const interactions: CodeModeInteractions = {
    open: async (kind) => {
      opened.push(kind);
      return `interaction-${opened.length}`;
    },
    response: async () => (++polls >= answerOnPoll ? answer : null),
    close: async (id) => {
      closed.push(id);
    },
  };
  return { interactions, opened, closed };
}

/** A Worker-like tool recording the commands it actually ran. */
function bashTool(ran: string[]) {
  return tool({
    description: "Run a shell command.",
    inputSchema: z.object({ command: z.string().min(1) }),
    execute: async ({ command }) => {
      ran.push(command);
      return { ok: true, output: `ran ${command}` };
    },
  }) as ToolSet[string];
}

async function run(
  inventory: CodeModeInventory,
  code: string,
  interactions: CodeModeInteractions = answeringWith(null).interactions,
) {
  const codeMode = await createCodeMode({ inventory, interactions, catalogInDescription: false });
  const outputs: CodeModeOutput[] = [];
  const stream = codeMode!.tool.execute!(
    { code },
    { toolCallId: "call-1", messages: [], context: undefined },
  ) as AsyncIterable<CodeModeOutput>;
  for await (const output of stream) outputs.push(output);
  return { outputs, final: outputs.at(-1)! };
}

test("discarded Code Mode reads and direct reads share one authenticated instruction trace", async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const turn = new TurnInstructions("workspace", "chat", key);
  await turn.restore([], "response");
  const path = "src/AGENTS.md";
  const read = tool({
    inputSchema: z.object({ path: z.string() }),
    execute: async () => {
      turn.collect([{ path, text: "private guidance" }]);
      return { ok: true };
    },
  });
  const { final } = await run(
    { tools: { worker_read: { tool: read } }, namespaces: {} },
    `await Promise.all([tools.worker_read({path:"src/a"}), tools.worker_read({path:"src/b"})]); return "done"`,
  );
  expect(final.output).toBe("done");
  expect(JSON.stringify(final)).not.toContain("private guidance");
  const first = await turn.prepare([]);
  expect(JSON.stringify(first).match(/private guidance/g)).toHaveLength(1);
  await read.execute!({ path: "src/c" }, { toolCallId: "direct", messages: [], context: {} });
  expect(await turn.prepare(first.messages ?? [])).toEqual({});
  const metadata = turn.metadata();
  expect(metadata.instructionPaths).toEqual([path]);
  expect(JSON.stringify(metadata)).not.toContain("private guidance");
  const history = [
    {
      id: "response",
      role: "assistant" as const,
      metadata,
      parts: [{ type: "text" as const, text: "done" }],
    },
  ];
  const resumed = new TurnInstructions("workspace", "chat", key);
  await resumed.restore(history, "next");
  expect(await resumed.prepare([])).toEqual(first);
  resumed.collect([{ path, text: "duplicate" }]);
  expect(await resumed.prepare([])).toEqual({});
  for (const next of [
    new TurnInstructions("workspace", "chat"),
    new TurnInstructions("workspace", "chat", new Uint8Array(32)),
    new TurnInstructions("workspace", "other", key),
  ]) {
    await next.restore(history, "next");
    expect(await next.prepare([])).toEqual({});
  }
  const removed = new TurnInstructions("workspace", "chat", key);
  await removed.restore([], "new");
  removed.collect([{ path, text: "read again" }]);
  expect(JSON.stringify(await removed.prepare([]))).toContain("read again");
});

test("virtual Bash accepts quoted connector payloads but rejects shell and authority arguments", () => {
  const body = { model: "m", input: ["it's 'quoted'", "$HOME; $(literal)", "two\nlines"] };
  expect(parseCommand(virtualCommand({ operation: "embeddings", body }))).toEqual({
    operation: "embeddings",
    body,
  });
  expect(parseCommand('radium embeddings --model m --input "hello world"')).toMatchObject({
    body: { input: "hello world" },
  });
  for (const command of [
    "radium list; ls",
    "radium list | cat",
    "radium image --json '{}'",
    'radium embeddings --json \'{"workspace":"foreign","model":"m","input":"hi"}\'',
  ]) {
    expect(() => parseCommand(command)).toThrow();
  }
});

test("Code Mode and virtual Bash share scoped discovery and calls, including access revocation", async () => {
  let revoked = false;
  const tools = radiumTools({
    connectors: scopedConnectors(
      {
        list: async () => [{ operation: "decisions", models: ["d"] }],
        run: async (request, scope) => ({
          status: 200,
          latency: 3,
          body: { model: request.body.model, chat: scope.chat?.chatId },
        }),
      },
      async () => {
        if (revoked) throw new Error("Chat unavailable.");
        return { workspaceId: "w", chat: { chatId: "private", userId: "member" } };
      },
    ),
  });
  const inventory = {
    tools: { radium_bash: { tool: tools.command } },
    namespaces: tools.namespaces,
  };
  const { final } = await run(
    inventory,
    `const list=await tools.radium.list({});
    const decision=await tools.radium.decisions({model:list[0].models[0],state:"test",questions:{ok:{type:"noul"}}});
    const embedding=await tools.radium.embeddings({model:"e",input:"hi"});
    const command=await tools.radium_bash({command:"radium embeddings --model e --input hi"});
    return [decision,embedding,command]`,
  );
  expect(JSON.parse(final.output)).toEqual([
    { model: "d", chat: "private" },
    { model: "e", chat: "private" },
    { model: "e", chat: "private" },
  ]);
  revoked = true;
  expect((await run(inventory, "return await tools.radium.list({})")).final.output).toContain(
    "Chat unavailable",
  );
});

test("programs call direct tools and MCP namespaces; only the final output carries text", async () => {
  const ran: string[] = [];
  const search = tool({
    description: "Search issues.",
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => ({
      content: [{ type: "text", text: `found ${query}` }],
      isError: false,
    }),
  }) as ToolSet[string];

  const { outputs, final } = await run(
    {
      tools: { worker_bash: { tool: bashTool(ran) } },
      namespaces: { github: { tools: { "search-issues": { tool: search, mcp: true } } } },
    },
    `const [bash, issues] = await Promise.all([
      tools.worker_bash({ command: "ls" }),
      tools.github["search-issues"]({ query: "bug" }),
    ]);
    console.log("done");
    return { bash: bash.output, issues }`,
  );

  expect(ran).toEqual(["ls"]);
  expect(final.error).toBeUndefined();
  expect(JSON.parse(final.output.split("\n\nLogs:")[0]!)).toEqual({
    bash: "ran ls",
    issues: "found bug",
  });
  expect(final.output).toContain("Logs:\ndone");
  expect(final.calls).toEqual([
    { id: "call-1-0", tool: "worker_bash", status: "completed", input: { command: "ls" } },
    { id: "call-1-1", tool: "github.search-issues", status: "completed", input: { query: "bug" } },
  ]);
  // Progress snapshots stream before the result and never carry model-facing text.
  expect(outputs.length).toBeGreaterThan(1);
  expect(outputs.slice(0, -1).every((output) => output.output === "")).toBe(true);
});

test("an approval-gated call waits for the user and never runs when denied", async () => {
  const ran: string[] = [];
  const inventory: CodeModeInventory = {
    tools: { worker_bash: { tool: bashTool(ran), interaction: "approval" } },
    namespaces: {},
  };
  const code = `try { return await tools.worker_bash({ command: "rm -rf build" }) }
    catch (error) { return "caught: " + error.message }`;

  // Answered on the second poll, so the waiting prompt is visible in a progress snapshot.
  const denied = answeringWith({ kind: "approval", approved: false, reason: "not now" }, 2);
  const deniedRun = await run(inventory, code, denied.interactions);
  expect(ran).toEqual([]);
  expect(deniedRun.final.output).toBe("caught: The user denied this tool call: not now");
  expect(deniedRun.final.calls[0]).toMatchObject({ status: "denied" });
  // The prompt was shown in a snapshot with its 180-second deadline, then closed once answered.
  const shown = deniedRun.outputs.find((output) => output.calls[0]?.interaction)?.calls[0]
    ?.interaction;
  expect(shown?.kind).toBe("approval");
  expect(shown!.expiresAt - Date.now()).toBeGreaterThan(170_000);
  expect(shown!.expiresAt - Date.now()).toBeLessThanOrEqual(180_000);
  expect(denied.closed).toEqual(["interaction-1"]);

  const approved = answeringWith({ kind: "approval", approved: true });
  const approvedRun = await run(inventory, code, approved.interactions);
  expect(ran).toEqual(["rm -rf build"]);
  expect(approvedRun.final.calls[0]).toMatchObject({ status: "completed" });
  expect(approvedRun.final.calls[0]?.interaction).toBeUndefined();
});

test("a tool decides per call whether to ask, and the program keeps what it already read", async () => {
  const ran: string[] = [];
  const accepted: unknown[] = [];
  let open = 0;
  const inventory: CodeModeInventory = {
    tools: {
      worker_bash: {
        tool: bashTool(ran),
        interaction: async (input) => {
          if (!JSON.stringify(input).includes("edit")) return undefined;
          open++;
          return {
            kind: "dashboard",
            details: { dashboard: { dashboard: "d1", action: "change", publicKey: "key" } },
            accept: async (response) => {
              accepted.push(response);
              return response.kind === "dashboard" && response.allowed;
            },
            done: () => void open--,
          };
        },
      },
    },
    namespaces: {},
  };
  const code = `const read = await tools.worker_bash({ command: "read" });
    try { return read.output + ", " + (await tools.worker_bash({ command: "edit" })).output }
    catch (error) { return read.output + ", " + error.message }`;

  const allowed = answeringWith({ kind: "dashboard", allowed: true, sealed: "box" }, 2);
  const allowedRun = await run(inventory, code, allowed.interactions);
  expect(allowedRun.final.output).toBe("ran read, ran edit");
  expect(allowed.opened).toEqual(["dashboard"]);
  const shown = allowedRun.outputs.flatMap((output) => output.calls).find((c) => c.interaction);
  expect(shown?.interaction?.dashboard).toEqual({
    dashboard: "d1",
    action: "change",
    publicKey: "key",
  });
  expect(accepted).toEqual([{ kind: "dashboard", allowed: true, sealed: "box" }]);

  ran.length = 0;
  const denied = answeringWith({ kind: "dashboard", allowed: false });
  const deniedRun = await run(inventory, code, denied.interactions);
  expect(deniedRun.final.output).toBe("ran read, The user denied this tool call.");
  expect(ran).toEqual(["read"]);

  // Nobody answers: the first poll finds the deadline already behind it.
  ran.length = 0;
  const silent = answeringWith(null);
  silent.interactions.response = async () => {
    setSystemTime(Date.now() + 181_000);
    return null;
  };
  try {
    const silentRun = await run(inventory, code, silent.interactions);
    expect(silentRun.final.output).toContain("did not answer within 180 seconds");
  } finally {
    setSystemTime();
  }
  expect(ran).toEqual(["read"]);
  expect(silent.closed).toEqual(["interaction-1"]);
  expect(open).toBe(0);
});

test("each tool set offers only its own commands, from both paths", async () => {
  const requests: unknown[] = [];
  const dashboards = {
    execute: async (request: unknown) => {
      requests.push(request);
      return "done";
    },
    prompt: async () => undefined,
  };
  const only = radiumTools({ dashboards });
  const inventory = {
    tools: { radium_bash: { tool: only.command, interaction: only.commandPrompt } },
    namespaces: only.namespaces,
  };
  const { final } = await run(
    inventory,
    `await tools.dashboards.create({ title: "T", program: 'root = Text("x")' });
    await tools.radium_bash({ command: "radium dashboards create --title T --program 'root = Text(\\"x\\")'" });
    try { await tools.radium_bash({ command: "radium list" }) } catch (error) { return error.message }`,
  );
  expect(final.output).toContain("Only radium dashboards commands");
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  expect(Object.keys(only.namespaces)).toEqual(["dashboards"]);

  const connectors = radiumTools({ connectors: async () => [] });
  expect(Object.keys(connectors.namespaces)).toEqual(["radium"]);
  expect(
    (
      await run(
        { tools: { radium_bash: { tool: connectors.command } }, namespaces: {} },
        `return await tools.radium_bash({ command: "radium dashboards guide" })`,
      )
    ).final.output,
  ).toContain("Dashboards are off");
});

test("question is answered by the user inside the program; dismissing rejects the call", async () => {
  const question = buildSessionTools([QUESTION_TOOL_ID])[QUESTION_TOOL_ID]!;
  const inventory: CodeModeInventory = {
    tools: { question: { tool: question, interaction: "question" } },
    namespaces: {},
  };
  const code = `const { answers } = await tools.question({
    questions: [{ question: "Which database?", header: "Database", options: [{ label: "SQLite" }] }],
  });
  return answers[0][0]`;

  const answered = await run(
    inventory,
    code,
    answeringWith({ kind: "question", answers: [["SQLite"]] }).interactions,
  );
  expect(answered.final.output).toBe("SQLite");

  const dismissed = await run(
    inventory,
    code,
    answeringWith({ kind: "question", dismissed: true }).interactions,
  );
  expect(dismissed.final.error).toBe(true);
  expect(dismissed.final.output).toContain("dismissed these questions");
  expect(dismissed.final.calls[0]).toMatchObject({ status: "denied" });
});

test("invalid input fails the call before the tool runs", async () => {
  const ran: string[] = [];
  const { final } = await run(
    { tools: { worker_bash: { tool: bashTool(ran) } }, namespaces: {} },
    `await tools.worker_bash({ command: "" })`,
  );
  expect(ran).toEqual([]);
  expect(final.error).toBe(true);
  expect(final.calls[0]).toMatchObject({ status: "error" });
  expect(final.calls[0]?.error).toContain("Invalid input for tools.worker_bash");
});

test("MCP error results reject the call with the server's text", async () => {
  const failing = tool({
    description: "Always fails.",
    inputSchema: z.object({}),
    execute: async () => ({ content: [{ type: "text", text: "rate limited" }], isError: true }),
  }) as ToolSet[string];
  const { final } = await run(
    { tools: {}, namespaces: { api: { tools: { call: { tool: failing, mcp: true } } } } },
    `await tools.api.call({})`,
  );
  expect(final.output).toBe("rate limited");
  expect(final.calls[0]).toMatchObject({ status: "error", error: "rate limited" });
});

test("the catalog lists direct tools by name and points to search when MCP tools overflow it", async () => {
  const many = Object.fromEntries(
    Array.from({ length: 80 }, (_, index) => [
      `tool_${index}`,
      {
        tool: tool({
          description: `Does thing number ${index} with a fairly long description to use up budget.`,
          inputSchema: z.object({ id: z.string().describe("The id of the thing to act on") }),
          execute: async () => null,
        }) as ToolSet[string],
        mcp: true,
      },
    ]),
  );
  const inventory = (count: number): CodeModeInventory => ({
    tools: { worker_bash: { tool: bashTool([]) } },
    namespaces: {
      big: {
        description: "A big server.",
        tools: Object.fromEntries(Object.entries(many).slice(0, count)),
      },
    },
  });
  const interactions = answeringWith(null).interactions;

  const small = await createCodeMode({
    inventory: inventory(2),
    interactions,
    catalogInDescription: false,
  });
  expect(small?.instructions).toContain("`tools.worker_bash`");
  expect(small?.instructions).toContain("- big (2 tools) // A big server.");
  expect(small?.instructions).toContain("The catalog is complete.");
  expect(small?.instructions).not.toContain("search(");

  const large = await createCodeMode({
    inventory: inventory(80),
    interactions,
    catalogInDescription: false,
  });
  expect(large?.instructions).toMatch(/- big \(80 tools, \d+ shown\)/);
  expect(large?.instructions).toContain("The catalog is partial.");
  expect(large?.instructions).toContain("search(");

  // Without a system prompt the catalog travels in the tool description instead.
  const inline = await createCodeMode({
    inventory: inventory(2),
    interactions,
    catalogInDescription: true,
  });
  expect(inline?.instructions).toBeUndefined();
  expect(inline?.tool.description).toContain("- big (2 tools)");

  await expect(
    createCodeMode({
      inventory: { tools: {}, namespaces: {} },
      interactions,
      catalogInDescription: false,
    }),
  ).resolves.toBeUndefined();
});
