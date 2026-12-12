import { describe, expect, test } from "bun:test";

import {
  boundedErrorDetail,
  errorDetailFromText,
  LocalAiError,
  LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS,
  LOCAL_AI_ERROR_DETAIL_MAX_LINES,
} from "./errors.js";

describe("boundedErrorDetail", () => {
  test("keeps the last lines, capped in count and length", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    const bounded = boundedErrorDetail(lines);
    expect(bounded).toHaveLength(LOCAL_AI_ERROR_DETAIL_MAX_LINES);
    expect(bounded[0]).toBe(`line ${100 - LOCAL_AI_ERROR_DETAIL_MAX_LINES}`);
    expect(bounded.at(-1)).toBe("line 99");

    const long = boundedErrorDetail(["x".repeat(2_000)]);
    expect(long[0]).toHaveLength(LOCAL_AI_ERROR_DETAIL_MAX_LINE_CHARS);
  });

  test("drops empty lines and strips ANSI and control characters", () => {
    const bounded = boundedErrorDetail(["", "  ", "\u001b[31mred\u001b[0m", "a\u0007b\tc"]);
    expect(bounded).toEqual(["red", "ab\tc"]);
  });

  test("redacts credential-shaped tokens but keeps their keys", () => {
    const bounded = boundedErrorDetail([
      "token hf_abcdefghij1234567890 rejected",
      "Authorization: Bearer abc.def.ghi",
      "download failed token=supersecretvalue",
    ]);
    expect(bounded.join("\n")).not.toContain("hf_abcdefghij1234567890");
    expect(bounded.join("\n")).not.toContain("abc.def.ghi");
    expect(bounded.join("\n")).not.toContain("supersecretvalue");
    expect(bounded[2]).toContain("token=[redacted]");
  });
});

describe("LocalAiError detail", () => {
  test("the message stays the fixed code and the excerpt rides beside it", () => {
    const error = new LocalAiError("LOCAL_AI_FAILED", ["unknown architecture `deepseek2-ocr`"]);
    expect(error.message).toBe("LOCAL_AI_FAILED");
    expect(error.code).toBe("LOCAL_AI_FAILED");
    expect(error.detail).toEqual(["unknown architecture `deepseek2-ocr`"]);
  });

  test("no lines means no detail", () => {
    expect(new LocalAiError("LOCAL_AI_FAILED").detail).toBeUndefined();
    expect(new LocalAiError("LOCAL_AI_FAILED", []).detail).toBeUndefined();
    expect(new LocalAiError("LOCAL_AI_FAILED", ["", "  "]).detail).toBeUndefined();
  });

  test("process-style text bounds into an excerpt", () => {
    const detail = errorDetailFromText("first\nsecond\r\nthird\n");
    expect(detail).toEqual(["first", "second", "third"]);
  });
});
