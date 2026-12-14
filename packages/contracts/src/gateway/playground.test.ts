import { expect, test } from "bun:test";
import { connectorRequest } from "./playground";

test("connector inputs enforce operation bounds and reject authority fields", () => {
  const body = { model: "m", input: ["one", "two"] };
  for (const invalid of [
    { input: Array(2049).fill("x") },
    { dimensions: 0 },
    { workspace: "other" },
  ]) {
    expect(
      connectorRequest.safeParse({ operation: "embeddings", body: { ...body, ...invalid } })
        .success,
    ).toBe(false);
  }
  const decision = { model: "m", state: "s", questions: { ok: { type: "noul" } } };
  expect(connectorRequest.safeParse({ operation: "decisions", body: decision }).success).toBe(true);
  for (const invalid of [
    { questions: {} },
    { state: Array(101).fill("x") },
    { assets: { img: { format: "pdf", data_base64: "YQ==" } } },
  ]) {
    expect(
      connectorRequest.safeParse({ operation: "decisions", body: { ...decision, ...invalid } })
        .success,
    ).toBe(false);
  }
});
