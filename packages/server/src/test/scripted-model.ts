import type { ImportModel } from "contracts/gateway/models";
import { z } from "zod";

/** One model answer: a tool call, or text that ends the reply. */
export type ScriptedStep = { tool: string; args: Record<string, unknown> } | { text: string };

const requestSchema = z.object({
  model: z.string(),
  messages: z.array(z.looseObject({ role: z.string(), content: z.unknown() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});
export type ScriptedRequest = z.infer<typeof requestSchema>;

/**
 * An OpenAI-compatible upstream whose answers a script decides from each request, so agent turns
 * run end to end without a real model. `script` maps a request that offers tools to the next step.
 */
export function startScriptedModel(
  script: (request: ScriptedRequest) => ScriptedStep | Promise<ScriptedStep>,
  port = 0,
) {
  const requests: ScriptedRequest[] = [];
  const server = Bun.serve({
    port,
    // A test can hold a model answer while exercising the downstream connection's idle limit.
    idleTimeout: 0,
    async fetch(request) {
      const body = requestSchema.parse(await request.json());
      // Title generation offers no tools and runs beside the turn; it must not take a step.
      if (body.tools) requests.push(body);
      const step = body.tools ? await script(body) : { text: "Scripted title" };
      const delta =
        "text" in step
          ? { role: "assistant", content: step.text }
          : {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call-${crypto.randomUUID()}`,
                  type: "function",
                  function: { name: step.tool, arguments: JSON.stringify(step.args) },
                },
              ],
            };
      const chunk = (choice: object, usage?: object) =>
        `data: ${JSON.stringify({
          id: "scripted",
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, ...choice }],
          ...(usage ? { usage } : {}),
        })}\n\n`;
      const finish = "text" in step ? "stop" : "tool_calls";
      return new Response(
        chunk({ delta, finish_reason: null }) +
          chunk(
            { delta: {}, finish_reason: finish },
            { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          ) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: () => server.stop(true),
  };
}

/** Catalogue entry of a tool-capable scripted model. */
export function scriptedModel(slug: string): ImportModel {
  return {
    global: {
      name: slug,
      slug,
      launch_date: Date.UTC(2026, 0, 1),
      type: "chat",
      description: "Scripted test model",
      reasoning: false,
      features: {},
      architecture: { input_modalities: ["text"], output_modalities: ["text"], tokenizer: "GPT" },
      author: { name: "Test Author", slug: "test-author" },
    },
    provider: {
      model: slug,
      context: 128_000,
      max_output: 4096,
      pricing: { input: "0.000001", output: "0.000002" },
      supported_parameters: ["tools"],
      moderated: false,
    },
  };
}
