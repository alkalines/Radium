import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { connectors, operations, virtualCommand } from "contracts/gateway/playground";
import {
  CapabilityPicker,
  PlaygroundLauncher,
  Workbench,
  curlCommand,
  parseDraft,
  plannedOperations,
  playgroundInitialState,
} from "./panel";
import { ResponsePane } from "./response";
import { decisionFields, embeddingFields, firstQuestion } from "./editors";
import { gatewaySections } from "../gateway-settings";

test("closed Gateway selector SSR shows the current operation; planned connectors are menu data, not SSR output", () => {
  expect(gatewaySections.map((section) => section.value)).not.toContain("playground");
  const html = renderToStaticMarkup(<CapabilityPicker operation="decisions" pick={() => {}} />);
  // The closed selector shows the current operation; its menu (portaled on open) lists the rest.
  expect(html).toContain('aria-label="Operation"');
  expect(html).toContain("Decisions");
  expect(plannedOperations.map((entry) => entry.label)).toEqual(["Image", "Video", "STT", "TTS"]);
  expect(operations.map((id) => connectors[id].label)).toEqual([
    "Decisions",
    "Extractions",
    "Embeddings",
  ]);
  // SSR renders only the closed trigger: the portaled menu (planned rows included) is not in it.
  expect(html).not.toContain("Planned");
  for (const entry of plannedOperations) expect(entry.Icon).toBeTruthy();
  expect(
    curlCommand({ operation: "decisions", body: { model: "m", state: "it's", questions: {} } }),
  ).toContain("curl /api/gateway/v1/decisions");
  expect(curlCommand({ operation: "embeddings", body: { model: "m", input: ["a"] } })).toContain(
    "$RADIUM_API_KEY",
  );
  expect(
    curlCommand({ operation: "decisions", body: { model: "m", state: "it's", questions: {} } }),
  ).toContain("it'\\''s");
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
    // The workbench leads with Run and the JSON panes; the equivalent HTTP surface stays a
    // quiet footer note, never a REST-client method bar.
    expect(pane).not.toContain("POST");
    expect(pane).toContain("Run");
    expect(pane).toContain(
      operation === "decisions" ? "/api/gateway/v1/decisions" : "/api/openai/v1/embeddings",
    );
  }
  const extraction = renderToStaticMarkup(
    <Workbench
      operation="extractions"
      models={["test/model"]}
      run={async () => {
        throw new Error("Unexpected send");
      }}
    />,
  );
  expect(extraction).toContain("Field key");
  expect(extraction).not.toContain("POST");
  expect(extraction).toContain("/api/gateway/v1/extractions");
});

test("fresh workbench seeds from the start intent; a reopened generation wins over it", () => {
  const saved = {
    id: "saved",
    createdAt: 1,
    request: {
      operation: "extractions" as const,
      body: { model: "d", state: "s", fields: {} },
    },
    result: { status: 200, latency: 1, body: {} },
  };
  expect(playgroundInitialState(saved, { operation: "embeddings", temporary: true })).toEqual({
    operation: "extractions",
    temporary: false,
  });
  expect(playgroundInitialState(undefined, { operation: "embeddings", temporary: true })).toEqual({
    operation: "embeddings",
    temporary: true,
  });
  expect(playgroundInitialState(undefined, undefined)).toEqual({
    operation: "decisions",
    temporary: false,
  });
  expect(playgroundInitialState(undefined, { operation: "bogus", temporary: true })).toEqual({
    operation: "decisions",
    temporary: false,
  });
});

test("the back and temporary pills carry their original labels and pressed state", () => {
  const back = renderToStaticMarkup(<PlaygroundLauncher mode="session" onOpen={() => {}} />);
  expect(back).toContain('aria-label="Back to session"');
  const off = renderToStaticMarkup(<PlaygroundLauncher mode="temporary" onOpen={() => {}} />);
  expect(off).toContain('aria-label="Enable temporary mode"');
  const on = renderToStaticMarkup(
    <PlaygroundLauncher mode="temporary" pressed onOpen={() => {}} />,
  );
  expect(on).toContain('aria-label="Disable temporary mode"');
  expect(on).toContain('aria-pressed="true"');
  expect(on).toContain("aren’t saved");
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
  expect(html).toContain("</code> · refusal");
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
    data: Array.from({ length: 30 }, (_, index) => ({
      object: "embedding",
      index,
      embedding: [1, -2, 3],
    })),
    usage: { prompt_tokens: 5, total_tokens: 5 },
  };
  const response = renderToStaticMarkup(
    <ResponsePane
      operation="embeddings"
      pending={false}
      result={{ status: 200, latency: 12, body }}
    />,
  );
  expect(response).toContain("30 vectors × 3 dimensions");
  // The vectors render as a map capped at 24 rows, not a number list: cells carry values in
  // their title, the total count stays visible, and row 25 is never rendered.
  expect(response).toContain("Vector map: 30 vectors by 3 dimensions");
  expect(response).toContain("first 24 of 30 vectors");
  expect(response).toContain("vector 1 · dim 0 · 1");
  expect(response).toContain("vector 24 · dim 2 · 3");
  expect(response).not.toContain("vector 25 · dim");
  expect(response).not.toContain("code-block-content");
  const error = renderToStaticMarkup(
    <ResponsePane
      operation="embeddings"
      pending={false}
      result={{ status: 400, latency: 1, body: { error: { message: "Unsupported dimensions" } } }}
    />,
  );
  expect(error).toContain("Unsupported dimensions");
});

test("extractions light up their spans in the state text instead of dumping JSON", () => {
  const state = "Please pay invoice INV-2291 now";
  const html = renderToStaticMarkup(
    <ResponsePane
      operation="extractions"
      pending={false}
      request={{
        operation: "extractions",
        body: { model: "d", state, fields: { invoice: { type: "text" } } },
      }}
      result={{
        status: 200,
        latency: 9,
        body: {
          id: "gen",
          model: "d",
          provider: "p",
          answers: {
            invoice: { type: "text", value: "INV-2291", confidence: 1, span: [19, 27] },
            missing: { type: "text", value: null, guess: "INV-2291", p_null: 0.9 },
          },
          usage: { input_tokens: 20, output_tokens: 4 },
        },
      }}
    />,
  );
  expect(html).toContain("<mark");
  expect(html).toContain("INV-2291");
  expect(html).toContain("confidence 100.0%");
  expect(html).toContain("guess INV-2291");
  expect(html).not.toContain("code-block-content");
});
