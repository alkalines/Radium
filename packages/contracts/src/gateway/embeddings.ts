import * as z from "zod";

/*
 * OpenAI-compatible Embeddings wire format accepted by `POST /api/openai/v1/embeddings`.
 * Bounds mirror the strictest common upstream caps: at most 2048 inputs per request, each a
 * non-empty string of at most 100k characters (generous against the 8192-token per-input caps
 * cloud providers enforce; the count bound keeps a request's total size explicit too).
 */

/** Maximum inputs per embeddings request (the strictest common upstream cap). */
export const EMBEDDINGS_MAX_INPUTS = 2048;
/** Maximum characters per input string. */
export const EMBEDDINGS_MAX_INPUT_CHARS = 100_000;
/** Maximum aggregate input characters per embeddings request. */
export const EMBEDDINGS_MAX_TOTAL_INPUT_CHARS = 1_000_000;
/** Maximum requested embedding dimensions. */
export const EMBEDDINGS_MAX_DIMENSIONS = 8192;

const embeddingInput = z.string().min(1).max(EMBEDDINGS_MAX_INPUT_CHARS);

export const Embeddings_RequestBody = z
  .object({
    model: z.string().min(1),
    input: z.union([embeddingInput, z.array(embeddingInput).min(1).max(EMBEDDINGS_MAX_INPUTS)]),
    dimensions: z.int().positive().max(EMBEDDINGS_MAX_DIMENSIONS).optional(),
    encoding_format: z.enum(["float", "base64"]).optional(),
    user: z.string().optional(),
  })
  .strict()
  .refine(
    (body) => {
      const values = Array.isArray(body.input) ? body.input : [body.input];
      const total = values.reduce((sum, value) => sum + value.length, 0);
      return EMBEDDINGS_MAX_TOTAL_INPUT_CHARS >= total;
    },
    { message: "Embedding inputs exceed the maximum total characters." },
  );

export const Embeddings_ResponseBody = z.object({
  object: z.literal("list"),
  data: z.array(
    z.object({
      object: z.literal("embedding"),
      index: z.int(),
      embedding: z.union([z.array(z.number()), z.string()]),
    }),
  ),
  model: z.string(),
  usage: z.object({
    prompt_tokens: z.int(),
    total_tokens: z.int(),
  }),
});

export type Embeddings_RequestBody_Type = z.infer<typeof Embeddings_RequestBody>;
export type Embeddings_Response_Type = z.infer<typeof Embeddings_ResponseBody>;
