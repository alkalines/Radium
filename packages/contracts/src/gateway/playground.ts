import { z } from "zod";
import {
  Decisions_RequestBody,
  Decisions_ResponseBody,
  Extractions_RequestBody,
} from "./decisions";
import { Embeddings_RequestBody, Embeddings_ResponseBody } from "./embeddings";

/** Only executable operations belong here. Planned panels cannot become tools. */
export const connectors = {
  decisions: {
    label: "Decisions",
    type: "decisions",
    request: Decisions_RequestBody,
    response: Decisions_ResponseBody,
  },
  // Extractions run on the same decisions-type models as decisions; only the fields differ.
  extractions: {
    label: "Extractions",
    type: "decisions",
    request: Extractions_RequestBody,
    response: Decisions_ResponseBody,
  },
  embeddings: {
    label: "Embeddings",
    type: "embedding",
    request: Embeddings_RequestBody,
    response: Embeddings_ResponseBody,
  },
} as const;

export type Operation = keyof typeof connectors;
export const operations = Object.keys(connectors) as Operation[];
export const connectorRequest = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("decisions"), body: connectors.decisions.request }),
  z.strictObject({ operation: z.literal("extractions"), body: connectors.extractions.request }),
  z.strictObject({ operation: z.literal("embeddings"), body: connectors.embeddings.request }),
]);
export type ConnectorRequest = z.infer<typeof connectorRequest>;
export type ConnectorResult = {
  status: number;
  latency: number;
  cost?: number;
  body: unknown;
};

export type PlaygroundGeneration = {
  id: string;
  createdAt: number;
  request: ConnectorRequest;
  result: ConnectorResult;
};

/** Quote as one literal argument, including apostrophes in user text. */
export function virtualCommand(request: ConnectorRequest) {
  const json = JSON.stringify(request.body).replaceAll("'", "'\\''");
  return `radium ${request.operation} --json '${json}'`;
}
