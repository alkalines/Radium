import type {
  Experimental_DecisionModelV4Answer,
  Experimental_DecisionModelV4CallOptions,
  Experimental_DecisionModelV4Input,
  Experimental_DecisionModelV4Question,
  Experimental_DecisionModelV4Result,
  Experimental_DecisionModelV4StatePart,
  Experimental_ExtractionModelV4Answer,
  Experimental_ExtractionModelV4Field,
  Experimental_ExtractionModelV4Result,
  JSONValue,
  LanguageModelV4FilePart,
} from "@ai-sdk/provider";

type DecisionModelV4CallOptions = Experimental_DecisionModelV4CallOptions;
type DecisionModelV4Input = Experimental_DecisionModelV4Input;
type DecisionModelV4Question = Experimental_DecisionModelV4Question;
type DecisionModelV4Result = Experimental_DecisionModelV4Result;
type DecisionModelV4StatePart = Experimental_DecisionModelV4StatePart;

import type {
  DecisionsJson,
  Decisions_Answer_Type,
  Decisions_RequestBody_Type,
  DecisionsStateType,
  ExtractionFieldType,
  Extractions_RequestBody_Type,
} from "./types";
import { mediaUrl } from "../media";

/*
 * Wire <-> provider-spec translation for the decisions/extractions service. The wire shape is
 * OpenRouter's alpha envelope; the spec shape is the AI SDK v4 decision/extraction contract.
 * `noul` is the wire spelling of the spec's `boolean`; `estimate`/`forecast` fields exist only
 * on the wire (served by the OpenRouter extraction model) and are capability errors elsewhere.
 */

/** Extraction fields in spec terms plus the two wire-only distribution field types. */
export type ExtendedExtractionField =
  | (Experimental_ExtractionModelV4Field & { unit?: string; null_threshold?: number })
  | Extract<ExtractionFieldType, { type: "estimate" | "forecast" }>;

type WireAsset = { format: string; data_base64: string };

const assetMediaType: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pdf: "application/pdf",
};

function asDecisionInput(value: DecisionsJson): DecisionModelV4Input {
  return value as DecisionModelV4Input;
}

function assetFilePart(asset: WireAsset): LanguageModelV4FilePart {
  const mediaType = Object.hasOwn(assetMediaType, asset.format)
    ? assetMediaType[asset.format]!
    : "application/octet-stream";
  return { type: "file", mediaType, data: { type: "data", data: asset.data_base64 } };
}

function filePart(mediaType: string, data: string): LanguageModelV4FilePart {
  const dataUrl = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(data);
  if (dataUrl) {
    return {
      type: "file",
      mediaType: dataUrl[1] ?? mediaType,
      data: { type: "data", data: dataUrl[3] ?? "" },
    };
  }
  if (/^https?:\/\//.test(data)) {
    return { type: "file", mediaType, data: { type: "url", url: mediaUrl(data) } };
  }
  return { type: "file", mediaType, data: { type: "data", data } };
}

/** Narrow an unknown JSON-shaped value to a plain object record. */
export function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize wire `state` to provider-spec parts. Whole-string asset references expand to file
 * parts when `expandAssets` (native providers); the OpenRouter models keep references as text
 * and receive the assets map separately so TypeSafe-class endpoints read them as references.
 */
export function translateState(
  state: DecisionsStateType,
  assets: Record<string, WireAsset> | undefined,
  expandAssets: boolean,
): DecisionModelV4StatePart[] {
  const expanded = (key: string): LanguageModelV4FilePart | undefined =>
    expandAssets && assets && Object.hasOwn(assets, key) ? assetFilePart(assets[key]!) : undefined;

  if (typeof state === "string") {
    return [expanded(state) ?? { type: "text", text: state }];
  }
  if (!Array.isArray(state)) {
    const entries = Object.entries(state);
    const hasReference =
      expandAssets &&
      entries.some(
        ([, value]) =>
          typeof value === "string" && assets !== undefined && Object.hasOwn(assets, value),
      );
    if (!hasReference) return [{ type: "json", value: state as JSONValue }];
    return entries.map(([key, value]) => {
      const part = typeof value === "string" ? expanded(value) : undefined;
      return part ?? { type: "json", value: { [key]: value } };
    });
  }
  return state.map((item) => {
    if (typeof item === "string") return expanded(item) ?? { type: "text", text: item };
    if (isRecordValue(item)) {
      switch (item.type) {
        case "text":
          return { type: "text", text: String(item.text ?? "") };
        case "image_url": {
          const url = isRecordValue(item.image_url) ? String(item.image_url.url ?? "") : "";
          const mime = /^data:([^;,]+)/.exec(url)?.[1];
          return filePart(mime ?? "image/*", url);
        }
        case "input_audio": {
          const audio = isRecordValue(item.input_audio) ? item.input_audio : {};
          return filePart(`audio/${String(audio.format ?? "mpeg")}`, String(audio.data ?? ""));
        }
        case "video_url":
          return filePart(
            "video/*",
            isRecordValue(item.video_url) ? String(item.video_url.url ?? "") : "",
          );
        default:
          return { type: "json", value: item as JSONValue };
      }
    }
    return { type: "json", value: item as JSONValue };
  });
}

function translateInput(value: DecisionsJson | null | undefined) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return asDecisionInput(value);
}

function translateCriterion(value: DecisionsJson | null): DecisionModelV4Input | null {
  return value === null ? null : asDecisionInput(value);
}

/** Wire questions to provider-spec questions (`noul` becomes `boolean`). */
export function translateQuestions(
  questions: Decisions_RequestBody_Type["questions"],
): DecisionModelV4CallOptions["questions"] {
  const translated: Record<string, DecisionModelV4Question> = {};
  for (const [id, question] of Object.entries(questions)) {
    switch (question.type) {
      case "noul":
        translated[id] = {
          type: "boolean",
          instructions: translateInput(question.instructions),
          ...(question.criteria
            ? {
                criteria: {
                  true: translateInput(question.criteria.true),
                  false: translateInput(question.criteria.false),
                },
              }
            : {}),
        };
        break;
      case "choice":
        translated[id] = {
          type: "choice",
          instructions: translateInput(question.instructions),
          criteria: Object.fromEntries(
            Object.entries(question.criteria).map(([key, value]) => [
              key,
              translateCriterion(value),
            ]),
          ),
        };
        break;
      case "score":
        translated[id] = {
          type: "score",
          instructions: translateInput(question.instructions),
          criteria: question.criteria.map((criterion) => translateCriterion(criterion)),
        };
        break;
      case "box":
        translated[id] = {
          type: "box",
          ...(question.instructions !== undefined
            ? { instructions: asDecisionInput(question.instructions) }
            : {}),
        };
        break;
    }
  }
  return translated;
}

/** Provider-spec questions back to wire questions (OpenRouter adapter request body). */
export function decisionQuestionsToWire(
  questions: DecisionModelV4CallOptions["questions"],
): Record<string, Record<string, unknown>> {
  const wire: Record<string, Record<string, unknown>> = {};
  for (const [id, question] of Object.entries(questions)) {
    switch (question.type) {
      case "boolean":
        wire[id] = {
          type: "noul",
          ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
          ...(question.criteria
            ? {
                criteria: {
                  ...(question.criteria.true !== undefined ? { true: question.criteria.true } : {}),
                  ...(question.criteria.false !== undefined
                    ? { false: question.criteria.false }
                    : {}),
                },
              }
            : {}),
        };
        break;
      case "choice":
        wire[id] = {
          type: "choice",
          ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
          criteria: question.criteria,
        };
        break;
      case "score":
        wire[id] = {
          type: "score",
          ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
          criteria: question.criteria,
        };
        break;
      case "box":
        wire[id] = {
          type: "box",
          ...(question.instructions !== undefined ? { instructions: question.instructions } : {}),
        };
        break;
    }
  }
  return wire;
}

type WireField = Extractions_RequestBody_Type["fields"][string];

function translateField(field: WireField): ExtendedExtractionField {
  if (field.type === "estimate" || field.type === "forecast") return field;
  const shared = {
    ...(field.instructions !== undefined ? { instructions: field.instructions } : {}),
    ...(field.unit !== undefined ? { unit: field.unit } : {}),
    ...(field.null_threshold !== undefined ? { null_threshold: field.null_threshold } : {}),
  };
  switch (field.type) {
    case "text":
    case "date":
    case "time":
    case "datetime":
      return { type: field.type, ...shared };
    case "number":
      return {
        type: "number",
        ...shared,
        ...(field.integer !== undefined ? { integer: field.integer } : {}),
        ...(field.decimals !== undefined ? { decimals: field.decimals } : {}),
      };
    case "duration":
      return {
        type: "duration",
        ...shared,
        unit: field.unit,
        ...(field.integer !== undefined ? { integer: field.integer } : {}),
        ...(field.decimals !== undefined ? { decimals: field.decimals } : {}),
      };
    case "list":
      return {
        type: "list",
        ...shared,
        items: field.items,
        ...(field.integer !== undefined ? { integer: field.integer } : {}),
        ...(field.decimals !== undefined ? { decimals: field.decimals } : {}),
      };
  }
}

/** Wire extraction fields to extended spec fields (shared types map; estimate/forecast pass through). */
export function translateFields(
  fields: Extractions_RequestBody_Type["fields"],
): Record<string, ExtendedExtractionField> {
  const translated: Record<string, ExtendedExtractionField> = {};
  for (const [id, field] of Object.entries(fields)) {
    translated[id] = translateField(field);
  }
  return translated;
}

/** Extended spec fields back to wire fields (OpenRouter adapter request body). */
export function extractionFieldsToWire(
  fields: Record<string, ExtendedExtractionField>,
): Record<string, Record<string, unknown>> {
  const wire: Record<string, Record<string, unknown>> = {};
  for (const [id, field] of Object.entries(fields)) {
    wire[id] = { ...field };
  }
  return wire;
}

/** The envelope forwarded to providers that accept it (OpenRouter adapter reads it; natives ignore it). */
export function envelopeProviderOptions(request: {
  provider?: Decisions_RequestBody_Type["provider"];
  user?: string;
  session_id?: string;
  trace?: Record<string, DecisionsJson>;
  assets?: Record<string, WireAsset>;
}) {
  const openrouter: Record<string, unknown> = {
    ...(request.provider !== undefined ? { provider: request.provider } : {}),
    ...(request.user !== undefined ? { user: request.user } : {}),
    ...(request.session_id !== undefined ? { session_id: request.session_id } : {}),
    ...(request.trace !== undefined ? { trace: request.trace } : {}),
    ...(request.assets !== undefined ? { assets: request.assets } : {}),
  };
  return Object.keys(openrouter).length > 0 ? { openrouter } : undefined;
}

function metadataRecord(metadata: DecisionModelV4Result["providerMetadata"], id: string) {
  if (!isRecordValue(metadata)) return undefined;
  for (const value of Object.values(metadata)) {
    if (isRecordValue(value) && isRecordValue(value.answers)) {
      const perQuestion = value.answers[id];
      if (isRecordValue(perQuestion)) return perQuestion;
    }
  }
  return undefined;
}

function numberField(record: Record<string, unknown> | undefined, key: string) {
  const value = record?.[key];
  return typeof value === "number" ? value : undefined;
}

/** Provider-spec decision answers back to wire answers, restoring confidence/legend from metadata. */
export function translateDecisionAnswers(
  result: DecisionModelV4Result,
): Record<string, Decisions_Answer_Type> {
  const answers: Record<string, Decisions_Answer_Type> = {};
  for (const [id, answer] of Object.entries(result.answers)) {
    const meta = metadataRecord(result.providerMetadata, id);
    const confidence = numberField(meta, "confidence");
    switch (answer.type) {
      case "boolean":
        answers[id] = { type: "noul", noul: answer.probability };
        break;
      case "choice":
        answers[id] = {
          type: "choice",
          choice: answer.choice,
          ...(answer.probabilities ? { probabilities: answer.probabilities } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
        };
        break;
      case "score":
        answers[id] = {
          type: "score",
          score: answer.score,
          ...(answer.probabilities ? { probabilities: answer.probabilities } : {}),
          ...(isRecordValue(meta?.legend) ? { legend: meta.legend } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
        };
        break;
      case "box":
        answers[id] = {
          type: "box",
          box: answer.box,
          ...(confidence !== undefined ? { confidence } : {}),
        };
        break;
      case "refusal":
        answers[id] = { type: "refusal" };
        break;
      default:
        // Forward-compatible pass-through of answer shapes this build has no type for.
        answers[id] = answer as Decisions_Answer_Type;
        break;
    }
  }
  return answers;
}

function utf16ToCodePoints(text: string, utf16Index: number): number {
  return Array.from(text.slice(0, Math.max(0, utf16Index))).length;
}

function codePointsToUtf16(text: string, codePointIndex: number): number {
  return Array.from(text).slice(0, Math.max(0, codePointIndex)).join("").length;
}

/** Provider-spec extraction answers back to wire answers (spans become code-point offsets). */
export function translateExtractionAnswers(
  result: Experimental_ExtractionModelV4Result,
  stateParts: readonly DecisionModelV4StatePart[],
): Record<string, Decisions_Answer_Type> {
  const answers: Record<string, Decisions_Answer_Type> = {};
  for (const [id, answer] of Object.entries(result.answers)) {
    answers[id] = extractionAnswerToWire(
      answer as Experimental_ExtractionModelV4Answer & Record<string, unknown>,
      stateParts,
    );
  }
  return answers;
}

function textSpanForSource(
  source: unknown,
  stateParts: readonly DecisionModelV4StatePart[],
): [number, number] | null {
  if (!isRecordValue(source) || source.type !== "text" || typeof source.part !== "number") {
    return null;
  }
  const part = stateParts[source.part];
  if (part?.type !== "text") return null;
  return [
    utf16ToCodePoints(part.text, Number(source.start ?? 0)),
    utf16ToCodePoints(part.text, Number(source.end ?? 0)),
  ];
}

function listWireExtras(
  answer: Record<string, unknown>,
  stateParts: readonly DecisionModelV4StatePart[],
): Record<string, unknown> {
  if (answer.type !== "list" || !Array.isArray(answer.items)) return {};
  const extras: Record<string, unknown> = {};
  const confidences = answer.items.map((item) =>
    isRecordValue(item) && typeof item.confidence === "number" ? item.confidence : undefined,
  );
  if (confidences.some((entry) => entry !== undefined)) {
    extras.confidences = confidences.map((entry) => entry ?? null);
  }
  const spans = answer.items.map((item) =>
    isRecordValue(item) ? textSpanForSource(item.source, stateParts) : null,
  );
  if (spans.some((entry) => entry !== null)) extras.spans = spans;
  return extras;
}

function sourceWireFields(
  answer: Record<string, unknown>,
  stateParts: readonly DecisionModelV4StatePart[],
): Record<string, unknown> {
  const span = textSpanForSource(answer.source, stateParts);
  if (span) return { span, source: "state" };
  const source = answer.source;
  if (isRecordValue(source) && source.type === "file" && typeof source.part === "number") {
    const part = stateParts[source.part];
    if (part?.type === "file") {
      if (part.mediaType.startsWith("image/")) return { source: "image" };
      if (part.mediaType === "application/pdf") return { source: "document" };
    }
  }
  return {};
}

function extractionAnswerToWire(
  answer: Record<string, unknown>,
  stateParts: readonly DecisionModelV4StatePart[],
): Decisions_Answer_Type {
  const wireDistribution: Record<string, unknown> = {};
  for (const key of [
    "mean",
    "median",
    "p10",
    "p90",
    "p_below",
    "p_above",
    "quantiles",
    "steps",
    "guess",
    "confidence",
  ]) {
    if (answer[key] !== undefined) wireDistribution[key] = answer[key];
  }
  if (answer.type === "estimate" || answer.type === "forecast") {
    let pNull: unknown;
    if (answer.p_null !== undefined) pNull = answer.p_null;
    else if (answer.pNull !== undefined) pNull = answer.pNull;
    return {
      ...answer,
      type: answer.type,
      value: answer.value ?? null,
      ...(pNull !== undefined ? { p_null: pNull } : {}),
      ...wireDistribution,
    } as Decisions_Answer_Type;
  }
  if (answer.type === "refusal") return { type: "refusal" };

  const pNull = typeof answer.pNull === "number" ? answer.pNull : undefined;
  return {
    type: answer.type,
    value: (answer.value ?? null) as unknown,
    ...(answer.guess !== undefined ? { guess: answer.guess } : {}),
    ...(pNull !== undefined ? { p_null: pNull } : {}),
    ...wireDistribution,
    ...listWireExtras(answer, stateParts),
    ...sourceWireFields(answer, stateParts),
    ...(Array.isArray(answer.spans) ? { spans: answer.spans } : {}),
  } as Decisions_Answer_Type;
}

/** Wire extraction answers to provider-spec answers (internal extraction model results). */
export function extractionWireAnswersToSpec(
  wireAnswers: Record<string, Record<string, unknown>>,
  stateText: string,
): Record<string, Experimental_ExtractionModelV4Answer> {
  const answers: Record<string, Experimental_ExtractionModelV4Answer> = {};
  for (const [id, answer] of Object.entries(wireAnswers)) {
    if (answer.type === "refusal") {
      answers[id] = { type: "refusal" };
      continue;
    }
    if (answer.type === "estimate" || answer.type === "forecast") {
      answers[id] = answer as unknown as Experimental_ExtractionModelV4Answer;
      continue;
    }
    if (answer.type === "list") {
      const confidences = Array.isArray(answer.confidences) ? answer.confidences : [];
      const spans = Array.isArray(answer.spans) ? answer.spans : [];
      const count = Math.max(
        confidences.length,
        spans.length,
        Array.isArray(answer.value) ? answer.value.length : 0,
      );
      answers[id] = {
        type: "list",
        value: (answer.value ?? null) as string[] | number[] | null,
        ...(typeof answer.confidence === "number" ? { confidence: answer.confidence } : {}),
        ...(typeof answer.p_null === "number" ? { pNull: answer.p_null } : {}),
        ...(count > 0
          ? {
              items: Array.from({ length: count }, (_, index) => ({
                ...(typeof confidences[index] === "number"
                  ? { confidence: confidences[index] }
                  : {}),
                ...(Array.isArray(spans[index]) && spans[index].length === 2
                  ? {
                      source: {
                        type: "text" as const,
                        part: 0,
                        start: codePointsToUtf16(stateText, Number(spans[index]![0])),
                        end: codePointsToUtf16(stateText, Number(spans[index]![1])),
                      },
                    }
                  : {}),
              })),
            }
          : {}),
      };
      continue;
    }
    const base: Record<string, unknown> = {
      type: answer.type,
      value: answer.value ?? null,
      ...(answer.guess !== undefined ? { guess: answer.guess } : {}),
      ...(typeof answer.p_null === "number" ? { pNull: answer.p_null } : {}),
      ...(typeof answer.confidence === "number" ? { confidence: answer.confidence } : {}),
    };
    if (Array.isArray(answer.span) && answer.span.length === 2) {
      base.source = {
        type: "text",
        part: 0,
        start: codePointsToUtf16(stateText, Number(answer.span[0])),
        end: codePointsToUtf16(stateText, Number(answer.span[1])),
      };
    }
    answers[id] = base as Experimental_ExtractionModelV4Answer;
  }
  return answers;
}

/** Wire decision answers to provider-spec answers (OpenRouter adapter results). */
export function decisionWireAnswersToSpec(wireAnswers: Record<string, Record<string, unknown>>): {
  answers: Record<string, Experimental_DecisionModelV4Answer>;
  metadata: Record<string, Record<string, JSONValue>>;
} {
  const answers: Record<string, Experimental_DecisionModelV4Answer> = {};
  const metadata: Record<string, Record<string, JSONValue>> = {};
  for (const [id, answer] of Object.entries(wireAnswers)) {
    const perQuestion: Record<string, JSONValue> = {};
    if (typeof answer.confidence === "number") perQuestion.confidence = answer.confidence;
    // Parsed from JSON upstream, so any present legend is already a JSON value.
    if (answer.legend !== undefined) perQuestion.legend = answer.legend as JSONValue;
    if (Object.keys(perQuestion).length > 0) metadata[id] = perQuestion;
    switch (answer.type) {
      case "noul":
        answers[id] = { type: "boolean", probability: Number(answer.noul) };
        break;
      case "choice":
        answers[id] = {
          type: "choice",
          choice: String(answer.choice),
          ...(isRecordValue(answer.probabilities)
            ? { probabilities: answer.probabilities as Record<string, number> }
            : {}),
        };
        break;
      case "score":
        answers[id] = {
          type: "score",
          score: Number(answer.score),
          ...(isRecordValue(answer.probabilities)
            ? { probabilities: answer.probabilities as Record<string, number> }
            : {}),
        };
        break;
      case "box":
        answers[id] = isRecordValue(answer.box)
          ? {
              type: "box",
              box: {
                top: Number(answer.box.top),
                bottom: Number(answer.box.bottom),
                left: Number(answer.box.left),
                right: Number(answer.box.right),
              },
            }
          : (answer as Experimental_DecisionModelV4Answer);
        break;
      case "refusal":
        answers[id] = { type: "refusal" };
        break;
      default:
        answers[id] = answer as Experimental_DecisionModelV4Answer;
        break;
    }
  }
  return { answers, metadata };
}
