import { expect, test } from "bun:test";
import type { TextStreamPart, ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { openUiRepairer, programErrors, withRepairedPrograms } from "./openui-repair";

// `@Format(value, style, decimals, currency)` with its last two arguments swapped: safe to run, but
// the component library cannot draw it.
const broken = 'root = Col([Text(@Format(5, "currency", "EUR", 0))])\n';
const fixed = 'root = Col([Text(@Format(5, "currency", 0, "EUR"))])';

function answering(...answers: string[]) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: answers.shift() ?? "" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
}

/** Streams one text part in small pieces through a repairer and returns what came out. */
async function run(
  text: string,
  model: MockLanguageModelV4,
  options: { signal?: AbortSignal; previous?: { source: string; code: string }[] } = {},
) {
  const repairer = openUiRepairer({
    htmlView: false,
    previous: options.previous ?? [],
    signal: options.signal ?? new AbortController().signal,
    model: async () => model,
  });
  const pieces = text.match(/[\s\S]{1,7}/g) ?? [];
  const parts = [
    { type: "text-start", id: "0" },
    ...pieces.map((piece) => ({ type: "text-delta", id: "0", text: piece })),
    { type: "text-end", id: "0" },
    { type: "finish" },
  ] as TextStreamPart<ToolSet>[];
  const stream = new ReadableStream<TextStreamPart<ToolSet>>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
  // Settled repairs add empty `raw` parts; everything the model wrote passes unchanged.
  const passed = await Array.fromAsync(repairer.watch(stream));
  expect(passed.filter((part): boolean => part.type !== "raw")).toEqual(parts);
  return repairer.metadata().openUiRepairs;
}

const fence = (code: string) => `\`\`\`openui-lang\n${code}\`\`\`\n`;

test("argument types the client refuses are errors on the server too", () => {
  expect(programErrors(broken, { htmlView: false })).toEqual([
    expect.stringContaining("/decimals"),
    expect.stringContaining("/currency"),
  ]);
  expect(programErrors(fixed, { htmlView: false })).toEqual([]);
});

test("a broken program is repaired, telling the model what an earlier answer still got wrong", async () => {
  const model = answering("root = Unknown()", `Here:\n${fence(`${fixed}\n`)}Done.`);
  expect(await run(`Before\n${fence(broken)}After`, model)).toEqual([
    { source: broken, code: fixed },
  ]);
  expect(model.doGenerateCalls).toHaveLength(2);
  const retry = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  expect(retry).toContain("/decimals");
  expect(retry).toContain("Unsupported component: Unknown");
});

test("programs that render never reach the model, even without a closing fence", async () => {
  const model = answering();
  expect(await run(fence(`${fixed}\n`), model)).toBeUndefined();
  expect(await run(`\`\`\`openui-lang\n${fixed}`, model)).toEqual([{ source: fixed, code: fixed }]);
  expect(model.doGenerateCalls).toHaveLength(0);
});

test("a program cut off midway is repaired once the text ends", async () => {
  const cut = 'root = Col([Text("One"), Text("Tw';
  const code = 'root = Col([Text("One")])';
  expect(await run(`\`\`\`openui-lang\n${cut}`, answering(fence(`${code}\n`)))).toEqual([
    { source: cut, code },
  ]);
});

test("a repair that does not help settles on the program as written; a stopped one records nothing", async () => {
  const unchanged = [{ source: broken, code: broken }];
  expect(await run(fence(broken), answering(broken, "root = Unknown()"))).toEqual(unchanged);
  expect(await run(fence(broken), answering(""))).toEqual(unchanged);
  const failing = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("provider down");
    },
  });
  expect(await run(fence(broken), failing)).toEqual(unchanged);
  const hanging = new MockLanguageModelV4({
    doGenerate: ({ abortSignal }) => {
      const { promise, reject } = Promise.withResolvers<never>();
      if (abortSignal?.aborted) reject(abortSignal.reason);
      abortSignal?.addEventListener("abort", () => reject(abortSignal.reason));
      return promise;
    },
  });
  const stop = new AbortController();
  const stopped = run(fence(broken), hanging, { signal: stop.signal });
  stop.abort();
  expect(await stopped).toBeUndefined();
});

test("a settled repair is reported while the main model is silent, without ending the reply", async () => {
  for (const [answer, code] of [
    [fixed, fixed],
    ["", broken],
  ] as const) {
    const repairer = openUiRepairer({
      htmlView: false,
      previous: [],
      signal: new AbortController().signal,
      model: async () => answering(answer),
    });
    const source = new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>();
    const writer = source.writable.getWriter();
    const reader = repairer.watch(source.readable).getReader();
    void writer.write({ type: "text-start", id: "0" });
    void writer.write({ type: "text-delta", id: "0", text: fence(broken) });
    expect((await reader.read()).value?.type).toBe("text-start");
    expect((await reader.read()).value?.type).toBe("text-delta");
    // The model writes nothing more, yet the reader hears about the repair.
    expect((await reader.read()).value?.type).toBe("raw");
    expect(repairer.metadata().openUiRepairs).toEqual([{ source: broken, code }]);
    void writer.write({ type: "text-delta", id: "0", text: "After" });
    expect((await reader.read()).value).toMatchObject({ type: "text-delta", text: "After" });
    await reader.cancel();
  }
});

test("one reply repairs at most four programs and keeps the repairs it continues", async () => {
  const programs = Array.from({ length: 6 }, (_, index) =>
    fence(`root = Col([Unknown(${index})])\n`),
  );
  const model = answering(...programs.map(() => fixed));
  const repairs = await run(programs.join("\n"), model);
  expect(repairs?.filter(({ code }) => code === fixed)).toHaveLength(4);
  // The two over the limit settle on their source instead of waiting for the reply to end.
  expect(repairs?.filter(({ source, code }) => code === source)).toHaveLength(2);
  const previous = [{ source: broken, code: fixed }];
  const continued = answering(fixed);
  expect(await run(fence(broken) + fence("root = Unknown()\n"), continued, { previous })).toEqual([
    ...previous,
    { source: "root = Unknown()\n", code: fixed },
  ]);
  expect(continued.doGenerateCalls).toHaveLength(1);
});

test("the turn model reads repaired programs, and only in assistant messages", () => {
  const text = `Before\n${fence(broken)}After`;
  const metadata = { openUiRepairs: [{ source: broken, code: fixed }] };
  const [assistant, user] = withRepairedPrograms([
    { id: "a", role: "assistant", metadata, parts: [{ type: "text", text }] },
    { id: "u", role: "user", metadata, parts: [{ type: "text", text }] },
  ]);
  expect(assistant!.parts).toEqual([{ type: "text", text: `Before\n${fence(`${fixed}\n`)}After` }]);
  expect(user!.parts).toEqual([{ type: "text", text }]);
});
