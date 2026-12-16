import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Workbench } from "./panel";

test("SSR of a reopened cloud generation shows its stored payload and response; render does not invoke run", () => {
  const entry = {
    id: "saved",
    createdAt: 1,
    request: { operation: "embeddings" as const, body: { model: "test", input: "local text" } },
    result: { status: 200, latency: 17, body: { data: [{ embedding: [0, 1] }] } },
  };
  let runs = 0;
  const html = renderToStaticMarkup(
    <Workbench
      opened={entry}
      operation="embeddings"
      models={["test"]}
      run={async () => {
        runs += 1;
        throw new Error("Unexpected rerun");
      }}
    />,
  );
  expect(html).toContain("local text");
  expect(html).toContain("17 ms");
  expect(html).toContain("Run again");
  // SSR proves only that rendering does not call the handler; mount effects and clicks are not
  // exercised without a DOM test setup.
  expect(runs).toBe(0);
});
test("SSR of a reopened extraction highlights spans from the opened request snapshot", () => {
  const state = "Please pay invoice INV-2291 now";
  let runs = 0;
  const html = renderToStaticMarkup(
    <Workbench
      opened={{
        id: "saved",
        createdAt: 1,
        request: {
          operation: "extractions",
          body: { model: "d", state, fields: { invoice: { type: "text" } } },
        },
        result: {
          status: 200,
          latency: 9,
          body: {
            id: "gen",
            model: "d",
            provider: "p",
            answers: {
              invoice: { type: "text", value: "INV-2291", confidence: 1, span: [19, 27] },
            },
            usage: { input_tokens: 20, output_tokens: 4 },
          },
        },
      }}
      operation="extractions"
      models={["d"]}
      run={async () => {
        runs += 1;
        throw new Error("Unexpected rerun");
      }}
    />,
  );
  expect(html).toContain("<mark");
  expect(html).toContain("INV-2291");
  expect(runs).toBe(0);
});
