import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Workbench } from "./panel";

test("reopening a cloud generation restores the original payload and response without executing it", () => {
  const entry = {
    id: "saved",
    createdAt: 1,
    request: { operation: "embeddings" as const, body: { model: "test", input: "local text" } },
    result: { status: 200, latency: 17, body: { data: [{ embedding: [0, 1] }] } },
  };
  const html = renderToStaticMarkup(
    <Workbench
      opened={entry}
      operation="embeddings"
      models={["test"]}
      run={async () => {
        throw new Error("Unexpected rerun");
      }}
    />,
  );
  expect(html).toContain("local text");
  expect(html).toContain("17 ms");
  expect(html).toContain("Run again");
});
