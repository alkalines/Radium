import * as z from "zod";

import { ProviderPreferences } from "./preferences";

/*
 * OpenRouter-shaped Decisions and Extractions wire contracts (alpha upstream). Bounds mirror the
 * strictest documented upstream limits; per-model support (question/field types, media parts,
 * asset formats) stays the upstream's call and surfaces as its 400 through attempt failures.
 */

/** A JSON value usable as question instructions/criteria or structured state content. */
export type DecisionsJson =
  | string
  | number
  | boolean
  | null
  | DecisionsJson[]
  | { [key: string]: DecisionsJson };

const decisionsJson: z.ZodType<DecisionsJson> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(decisionsJson),
    z.record(z.string(), decisionsJson),
  ]),
);

/** Depth/size bound for structured JSON content (instructions, criteria, state objects). */
function jsonWithinBounds(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "string") return value.length <= 200_000;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.length <= 1000 && value.every((entry) => jsonWithinBounds(entry, depth + 1));
  }
  if (typeof value === "object") {
    const entries = Object.values(value);
    return entries.length <= 1000 && entries.every((entry) => jsonWithinBounds(entry, depth + 1));
  }
  return false;
}

const boundedJson = decisionsJson.refine((value) => jsonWithinBounds(value), {
  message: "JSON content exceeds the supported depth or size.",
});

/** Question/field key: the upstream key grammar, at most 100 entries per map. */
const entryKey = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const entryMap = <T extends z.ZodType>(value: T) =>
  z
    .record(entryKey, value)
    .refine((map) => Object.keys(map).length >= 1 && Object.keys(map).length <= 100, {
      message: "Expected between 1 and 100 entries.",
    });

function assetMap<T extends z.ZodType>(value: T) {
  const assets = z.record(entryKey, value);
  return assets.refine((map) => Object.keys(map).length <= 16, {
    message: "Expected at most 16 assets.",
  });
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const dataBase64 = z.string().min(1).max(8_000_000).regex(BASE64);

const imageAsset = z
  .object({
    type: z.literal("image").optional(),
    format: z.enum(["png", "jpg", "jpeg"]),
    data_base64: dataBase64,
  })
  .strict();

const extractionAsset = z
  .object({
    type: z.enum(["image", "document"]).optional(),
    format: z.enum(["png", "jpg", "jpeg", "webp", "pdf"]),
    data_base64: dataBase64,
  })
  .strict();

/** One item of an array `state`: a media/text part, or arbitrary structured JSON. */
const statePart = z.union([
  z.object({ type: z.literal("text"), text: z.string().max(200_000) }).strict(),
  z
    .object({
      type: z.literal("image_url"),
      image_url: z.object({ url: z.string().min(1).max(8192) }).strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal("input_audio"),
      input_audio: z
        .object({ data: z.string().min(1).max(8_000_000), format: z.string().min(1).max(16) })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal("video_url"),
      video_url: z.object({ url: z.string().min(1).max(8192) }).strict(),
    })
    .strict(),
  boundedJson,
]);

/** Decisions `state`: plain string, JSON object, or array of parts/JSON items. */
export const DecisionsState = z.union([
  z.string().max(1_000_000),
  z.record(z.string(), boundedJson),
  z.array(statePart).min(1).max(100),
]);

export type DecisionsStateType = z.infer<typeof DecisionsState>;

const questionInput = z.union([boundedJson, z.null()]).optional();

const noulQuestion = z
  .object({
    type: z.literal("noul"),
    instructions: questionInput,
    criteria: z
      .union([
        z
          .object({
            true: questionInput,
            false: questionInput,
          })
          .strict(),
        z.null(),
      ])
      .optional(),
  })
  .strict();

const choiceQuestion = z
  .object({
    type: z.literal("choice"),
    instructions: questionInput,
    criteria: z
      .record(z.string().min(1).max(256), z.union([boundedJson, z.null()]))
      .refine((map) => Object.keys(map).length >= 1 && Object.keys(map).length <= 100, {
        message: "Choice criteria must hold between 1 and 100 options.",
      }),
  })
  .strict();

const scoreQuestion = z
  .object({
    type: z.literal("score"),
    instructions: questionInput,
    criteria: z
      .array(z.union([boundedJson, z.null()]))
      .min(1)
      .max(64),
  })
  .strict();

const boxQuestion = z
  .object({
    type: z.literal("box"),
    instructions: questionInput,
  })
  .strict();

export const DecisionsQuestion = z.discriminatedUnion("type", [
  noulQuestion,
  choiceQuestion,
  scoreQuestion,
  boxQuestion,
]);

export type DecisionsQuestionType = z.infer<typeof DecisionsQuestion>;

const envelopeFields = {
  provider: z.optional(z.union([z.string(), ProviderPreferences])),
  session_id: z.optional(z.string().min(1).max(256)),
  user: z.optional(z.string().max(256)),
  trace: z.optional(z.record(z.string(), boundedJson)),
};

export const Decisions_RequestBody = z
  .object({
    model: z.string().min(1).max(256),
    state: DecisionsState,
    questions: entryMap(DecisionsQuestion),
    assets: z.optional(assetMap(imageAsset)),
    ...envelopeFields,
  })
  .strict();

export type Decisions_RequestBody_Type = z.infer<typeof Decisions_RequestBody>;

const nullThreshold = z.optional(z.number().min(0).max(1));
const fieldInstructions = z.optional(z.string());
const fieldUnit = z.optional(z.string().max(64));
const decimals = z.optional(z.number().int().min(0).max(6));

const textField = z
  .object({
    type: z.literal("text"),
    instructions: fieldInstructions,
    unit: fieldUnit,
    null_threshold: nullThreshold,
  })
  .strict();

const numberField = z
  .object({
    type: z.literal("number"),
    instructions: fieldInstructions,
    unit: fieldUnit,
    integer: z.optional(z.boolean()),
    decimals,
    null_threshold: nullThreshold,
  })
  .strict();

const temporalField = (type: "date" | "time" | "datetime") =>
  z
    .object({
      type: z.literal(type),
      instructions: fieldInstructions,
      unit: fieldUnit,
      null_threshold: nullThreshold,
    })
    .strict();

const durationField = z
  .object({
    type: z.literal("duration"),
    instructions: fieldInstructions,
    unit: z.optional(z.enum(["seconds", "minutes", "hours", "days", "weeks", "months", "years"])),
    integer: z.optional(z.boolean()),
    decimals,
    null_threshold: nullThreshold,
  })
  .strict();

const listField = z
  .object({
    type: z.literal("list"),
    instructions: fieldInstructions,
    unit: fieldUnit,
    items: z.enum(["text", "number", "date"]),
    integer: z.optional(z.boolean()),
    decimals,
    null_threshold: nullThreshold,
  })
  .strict();

const estimateBound = z.union([z.number().finite(), z.string().min(1).max(64)]);
const estimateStep = z.union([
  z.number().finite().positive(),
  z.literal("month"),
  z.literal("year"),
]);

const estimateField = z
  .object({
    type: z.literal("estimate"),
    instructions: fieldInstructions,
    unit: fieldUnit,
    min: estimateBound,
    max: estimateBound,
    step: z.optional(estimateStep),
    scale: z.optional(z.enum(["linear", "log"])),
    null_threshold: nullThreshold,
  })
  .strict();

const forecastField = z
  .object({
    type: z.literal("forecast"),
    instructions: fieldInstructions,
    unit: fieldUnit,
    min: estimateBound,
    max: estimateBound,
    step: z.optional(estimateStep),
    scale: z.optional(z.enum(["linear", "log"])),
    horizon: z.number().int().min(1).max(64),
    interval: z.enum(["step", "minute", "hour", "day", "week", "month", "quarter", "year"]),
    null_threshold: nullThreshold,
  })
  .strict();

export const ExtractionField = z.discriminatedUnion("type", [
  textField,
  numberField,
  temporalField("date"),
  temporalField("time"),
  temporalField("datetime"),
  durationField,
  listField,
  estimateField,
  forecastField,
]);

export type ExtractionFieldType = z.infer<typeof ExtractionField>;

export const Extractions_RequestBody = z
  .object({
    model: z.string().min(1).max(256),
    // Text only upstream; may be omitted or empty when `assets` carry the content.
    state: z.optional(z.string()),
    fields: entryMap(ExtractionField),
    assets: z.optional(assetMap(extractionAsset)),
    reference_date: z.optional(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
    ...envelopeFields,
  })
  .strict();

export type Extractions_RequestBody_Type = z.infer<typeof Extractions_RequestBody>;

/** One wire answer: a typed object whose remaining fields pass through as produced. */
export const Decisions_AnswerBody = z.object({ type: z.string() }).loose();

export type Decisions_Answer_Type = z.infer<typeof Decisions_AnswerBody>;

const decisionsUsage = z
  .object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    cost: z.optional(z.number()),
  })
  .loose();

/** Shared decisions/extractions response envelope; answer payloads stay loose. */
export const Decisions_ResponseBody = z
  .object({
    id: z.string(),
    model: z.string(),
    provider: z.string(),
    answers: z.record(z.string(), Decisions_AnswerBody),
    usage: decisionsUsage,
    annotations: z.optional(z.array(z.unknown())),
  })
  .loose();

export type Decisions_Response_Type = z.infer<typeof Decisions_ResponseBody>;

export type Extractions_Response_Type = Decisions_Response_Type & {
  truncated?: boolean;
};
