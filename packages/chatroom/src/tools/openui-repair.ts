import { createParser, type LibraryJSONSchema } from "@openuidev/lang-core";
import {
  generateText,
  type LanguageModel,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
  type UIMessage,
} from "ai";

import { inlineBlocks, type OpenUiRepair, openUiRepairs } from "./openui-blocks";
import schema from "./openui-intelligent-schema.json";
import { openUiRepairPrompt } from "./openui-prompt";
import { OPENUI_VERSION, validateOpenUi } from "./openui-validation";

/** Programs one request repairs; a reply that breaks more than this keeps their source. */
const MAX_REPAIRS = 4;
/** Answers the repair model may give for one program; later ones see what was still wrong. */
const MAX_ATTEMPTS = 2;
/** The reply stays open while its last repair runs, so one program cannot hold it for longer. */
const REPAIR_TIMEOUT_MS = 60_000;

/** The version {@link OPENUI_VERSION} library's parser, with the argument types the client checks. */
export const openUiParser = createParser(schema as unknown as LibraryJSONSchema);

/**
 * Why the client would show a finished version {@link OPENUI_VERSION} program as source; empty
 * when it renders. Safety first (`validateOpenUi`), then the argument types of the component
 * library, which the client checks with the same parser.
 */
export function programErrors(code: string, options: { htmlView: boolean }): string[] {
  const safe = validateOpenUi(code, { version: OPENUI_VERSION, htmlView: options.htmlView });
  if (!safe.ok) return safe.errors;
  if (code.includes("]]>openui:")) return ["Write plain statements without section markers."];
  const { root, meta } = openUiParser.parse(code);
  const errors = meta.errors.map(
    ({ component, message, statementId }) =>
      `${statementId ? `${statementId}: ` : ""}${component}: ${message}`,
  );
  return errors.length || root ? errors : ["Declare root = Component(...)."];
}

/** The program in a model answer: the first fence's content, or the whole answer without one. */
function programFrom(answer: string): string {
  const fence = /^ {0,3}```[^\n]*\n/m.exec(answer);
  if (!fence) return answer.trim();
  const body = answer.slice(fence.index + fence[0].length);
  const end = body.search(/^ {0,3}```/m);
  return (end < 0 ? body : body.slice(0, end)).trim();
}

/**
 * Asks `model` to correct a program, checking each answer like any other program. Resolves the
 * working program, or `null` when no answer renders. Provider failures propagate; their messages
 * can echo the program, so callers must not forward them.
 */
export async function repairProgram(
  model: LanguageModel,
  source: string,
  options: { htmlView: boolean; errors: string[]; signal: AbortSignal },
): Promise<string | null> {
  let problems = options.errors;
  const messages: ModelMessage[] = [];
  let request = `Program:\n\`\`\`openui-lang\n${source.trimEnd()}\n\`\`\``;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    messages.push({
      role: "user",
      content: `${request}\n\nProblems:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    });
    const { text } = await generateText({
      model,
      instructions: openUiRepairPrompt({ htmlView: options.htmlView }),
      messages,
      abortSignal: options.signal,
    });
    if (!text.trim()) return null;
    const code = programFrom(text);
    problems = programErrors(code, options);
    if (!problems.length) return code;
    messages.push({ role: "assistant", content: text });
    request = "That program still does not render.";
  }
  return null;
}

/**
 * Watches one reply and repairs the programs in it that would not render. A repair starts as soon
 * as its fence closes and runs beside the reply; the `finish` part waits for the running ones, so
 * the final message metadata can carry them. Every settled repair is reported at once, also one
 * that did not help: its program is recorded as its own replacement, so readers stop waiting for
 * it. A stopped repair changes nothing.
 *
 * @param options.previous Repairs already stored on the message this request continues.
 * @param options.model Resolves the repair model; called only once a program needs it.
 */
export function openUiRepairer(options: {
  htmlView: boolean;
  previous: OpenUiRepair[];
  signal: AbortSignal;
  model: () => Promise<LanguageModel>;
}) {
  const repairs = [...options.previous];
  const seen = new Set(repairs.map((repair) => repair.source));
  const running: Array<Promise<void>> = [];
  let reported = repairs.length;
  let text = "";
  let report = () => {};

  async function repair(source: string, errors: string[]) {
    let code: string | null = null;
    try {
      code = await repairProgram(await options.model(), source, {
        htmlView: options.htmlView,
        errors,
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(REPAIR_TIMEOUT_MS)]),
      });
    } catch {
      console.warn("[chats] Rich UI repair failed");
    }
    if (options.signal.aborted) return;
    repairs.push({ source, code: code ?? source });
    report();
  }

  function scan(ended: boolean) {
    for (const block of inlineBlocks(text)) {
      if (block.kind !== "program" || (!block.closed && !ended) || seen.has(block.code)) continue;
      const errors = programErrors(block.code, options);
      if (!errors.length && block.closed) continue;
      seen.add(block.code);
      // A complete program whose closing fence never came needs no model.
      if (!errors.length) repairs.push({ source: block.code, code: block.code });
      else if (block.code.trim() && running.length < MAX_REPAIRS)
        running.push(repair(block.code, errors));
      else if (block.code) repairs.push({ source: block.code, code: block.code });
    }
  }

  return {
    watch<TOOLS extends ToolSet>(
      stream: ReadableStream<TextStreamPart<TOOLS>>,
    ): ReadableStream<TextStreamPart<TOOLS>> {
      return stream.pipeThrough(
        new TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>>({
          start(controller) {
            // Metadata travels with stream parts. The model may be silent for a while (a long tool
            // call), so a settled repair sends an empty `raw` part, which readers never see.
            report = () => {
              try {
                controller.enqueue({ type: "raw", rawValue: undefined });
              } catch {
                // The reply failed or its reader left before the repair settled.
              }
            };
          },
          async transform(part, controller) {
            if (part.type === "text-start") text = "";
            else if (part.type === "text-delta") {
              text += part.text;
              if (part.text.includes("`")) scan(false);
            } else if (part.type === "text-end") scan(true);
            else if (part.type === "finish") await Promise.all(running);
            controller.enqueue(part);
          },
        }),
      );
    },
    /** Message metadata for repairs finished since the last call; empty when there are none. */
    metadata(): { openUiRepairs?: OpenUiRepair[] } {
      if (repairs.length === reported) return {};
      reported = repairs.length;
      return { openUiRepairs: [...repairs] };
    },
  };
}

/** Shows the turn model the programs its reader sees, so it does not repeat a repaired mistake. */
export function withRepairedPrograms(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    const repairs = message.role === "assistant" ? openUiRepairs(message.metadata) : [];
    if (!repairs.length) return message;
    return {
      ...message,
      parts: message.parts.map((part) =>
        part.type === "text"
          ? {
              ...part,
              text: repairs.reduce(
                (result, { source, code }) => result.replace(source, () => `${code.trimEnd()}\n`),
                part.text,
              ),
            }
          : part,
      ),
    };
  });
}
