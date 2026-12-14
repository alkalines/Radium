import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { virtualCommand } from "contracts/gateway/playground";
import { CapabilityPicker, Workbench, parseDraft } from "./panel";
import { ResponsePane } from "./response";
import { decisionFields, embeddingFields, firstQuestion } from "./editors";
import { gatewaySections } from "../gateway-settings";

test("Gateway offers the two active operations and disabled future connectors", () => {
  expect(gatewaySections.map((section) => section.value)).not.toContain("playground");
  const html = renderToStaticMarkup(<CapabilityPicker operation="decisions" pick={() => {}} />);
  for (const label of ["Image", "Video", "STT", "TTS"])
    expect(html).toMatch(new RegExp(`disabled=""[^>]*>${label} .*?Planned`));
  for (const operation of ["decisions", "embeddings"] as const) {
    const pane = renderToStaticMarkup(
      <Workbench
        operation={operation}
        models={["test/model"]}
        run={async () => {
          throw new Error("Unexpected send");
        }}
      />,
    );
    expect(pane).toContain("test/model");
    expect(pane).toContain(operation === "decisions" ? "Question type" : "Dimensions");
    expect(pane).toContain("Copy command");
  }
});

test("choice drafts preserve instructions, reject duplicate keys and support edited JSON", () => {
  const fields = () => ({
    model: "d",
    ...decisionFields("text", [
      { ...firstQuestion, type: "choice", criteria: "a: accept\nb: reject" },
    ]),
  });
  const draft = parseDraft("decisions", undefined, fields, ["d"]);
  expect(draft.request?.body).toMatchObject({
    state: "text",
    questions: { q1: { criteria: { a: "accept", b: "reject" } } },
  });
  expect(() => decisionFields("", [firstQuestion, firstQuestion])).toThrow("unique");
  const raw = JSON.stringify({ ...fields(), state: { priority: 1 } });
  const edited = parseDraft("decisions", raw, fields, ["d"]);
  expect(edited.request && virtualCommand(edited.request)).toContain('"priority":1');
  expect(parseDraft("decisions", "{", fields, ["d"]).request).toBeUndefined();
  expect(parseDraft("decisions", raw, fields, []).request).toBeUndefined();
  const body = {
    id: "gen",
    model: "d",
    provider: "p",
    answers: {
      result: { type: "choice", choice: "a", probabilities: { a: 0.87 } },
      blocked: { type: "refusal" },
    },
    usage: { input_tokens: 12, output_tokens: 1 },
  };
  const html = renderToStaticMarkup(
    <ResponsePane
      operation="decisions"
      pending={false}
      result={{ status: 200, latency: 8, body }}
    />,
  );
  expect(html).toContain("87.0%");
  expect(html).toContain("blocked · refusal");
});

test("embeddings preserve batches, vector previews and error envelopes", () => {
  const fields = () => ({
    model: "e",
    ...embeddingFields({ input: "one\ntwo", dimensions: "3", encoding: "float" }),
  });
  expect(parseDraft("embeddings", undefined, fields, ["e"]).request?.body).toEqual({
    model: "e",
    input: ["one", "two"],
    dimensions: 3,
    encoding_format: "float",
  });
  const body = {
    object: "list",
    model: "e",
    data: [{ object: "embedding", index: 0, embedding: [1, 2, 3] }],
    usage: { prompt_tokens: 5, total_tokens: 5 },
  };
  const response = renderToStaticMarkup(
    <ResponsePane
      operation="embeddings"
      pending={false}
      result={{ status: 200, latency: 12, body }}
    />,
  );
  expect(response).toContain("1 vector × 3 dimensions");
  expect(response).toContain("1, 2, 3");
  const error = renderToStaticMarkup(
    <ResponsePane
      operation="embeddings"
      pending={false}
      result={{ status: 400, latency: 1, body: { error: { message: "Unsupported dimensions" } } }}
    />,
  );
  expect(error).toContain("Unsupported dimensions");
});
