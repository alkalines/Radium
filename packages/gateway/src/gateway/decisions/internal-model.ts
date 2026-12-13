import { gatewayErrorFromBody } from "../routing/failures";
import type { GatewayDeps } from "../../deps";
import type { DecisionsContext } from "./service";
import { createExtraction } from "./service";
import { extractionWireAnswersToSpec } from "./translate";
import type {
  Experimental_DecisionModelV4StatePart,
  Experimental_ExtractionModelV4,
  Experimental_ExtractionModelV4CallOptions,
} from "@ai-sdk/provider";
import { InvalidArgumentError } from "ai";

/** Who an internal extraction runs for; identities come from the caller's authorization check. */
export type InternalExtractionContext = Pick<
  DecisionsContext,
  "workspaceId" | "chat" | "onGeneration" | "capture"
> & {
  deps: GatewayDeps;
};

function stateTextOf(parts: readonly Experimental_DecisionModelV4StatePart[]): string {
  return parts
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "json") return JSON.stringify(part.value);
      throw new InvalidArgumentError({
        parameter: "state",
        value: part.mediaType,
        message: "Internal extractions read text state only.",
      });
    })
    .join("\n");
}

function instructionsText(instructions: unknown): string | undefined {
  if (instructions === undefined || instructions === null) return undefined;
  return typeof instructions === "string" ? instructions : JSON.stringify(instructions);
}

/**
 * A trusted in-process extraction model over the ordinary workspace Gateway pipeline (routing,
 * failover, usage recording, capture), for Chatroom title extraction. The call runs the same
 * `createExtraction` service the HTTP surface serves, under the caller's authorized context, so
 * titles are captured and settled exactly like direct extractions.
 */
export function createInternalExtractionModel(
  context: InternalExtractionContext,
  modelId: string,
): Experimental_ExtractionModelV4 {
  return {
    specificationVersion: "v4",
    provider: "radium.gateway",
    modelId,
    supportedFieldTypes: ["text", "number", "date", "time", "datetime", "duration", "list"],
    async doExtract(options: Experimental_ExtractionModelV4CallOptions) {
      const state = stateTextOf(options.state);
      const fields: Record<string, Record<string, unknown>> = {};
      for (const [id, field] of Object.entries(options.fields)) {
        fields[id] = {
          ...field,
          ...(instructionsText(field.instructions) !== undefined
            ? { instructions: instructionsText(field.instructions) }
            : {}),
        };
      }
      const request = {
        model: modelId,
        state,
        fields,
        ...(options.referenceDate ? { reference_date: options.referenceDate } : {}),
      };
      const response = await createExtraction(request as Parameters<typeof createExtraction>[0], {
        ...context,
        signal: options.abortSignal ?? null,
        rawBody: request,
      });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => undefined);
        throw (
          gatewayErrorFromBody(body, response.status) ??
          new Error(`Gateway request failed (${response.status}).`)
        );
      }
      const wire = (await response.json()) as {
        id?: string;
        model?: string;
        answers: Record<string, Record<string, unknown>>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      return {
        answers: extractionWireAnswersToSpec(wire.answers, state),
        usage: wire.usage
          ? { inputTokens: wire.usage.input_tokens, outputTokens: wire.usage.output_tokens }
          : undefined,
        warnings: [],
        response: { id: wire.id, modelId: wire.model },
      };
    },
  };
}
