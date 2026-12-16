import { describe, expect, test } from "bun:test";
import type { AcpConfig } from "./contract";
import { acpConfigValueFor, acpModelName } from "./models";

const config: AcpConfig = {
  options: [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "radium/model-a",
      choices: [
        { value: "radium/model-a", name: "Radium Gateway / Model A" },
        { value: "radium/model-b", name: "Radium Gateway / Model B" },
        { value: "other", name: "Other" },
      ],
    },
    { type: "boolean", id: "flag", name: "Flag", currentValue: false },
  ],
};

describe("acpConfigValueFor", () => {
  test("exact choice values and non-string values pass through", () => {
    expect(acpConfigValueFor(config, "model", "radium/model-b")).toBe("radium/model-b");
    expect(acpConfigValueFor(config, "model", "other")).toBe("other");
    expect(acpConfigValueFor(config, "flag", true)).toBe(true);
  });

  test("a Gateway slug maps to the provider-prefixed choice", () => {
    expect(acpConfigValueFor(config, "model", "model-b")).toBe("radium/model-b");
  });

  test("an exact radium choice wins over an earlier native-provider choice for the same slug", () => {
    const both: AcpConfig = {
      options: [
        {
          type: "select",
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "openai/model-a",
          choices: [
            { value: "openai/model-a", name: "OpenAI Model A" },
            { value: "radium/model-a", name: "Radium Gateway / Model A" },
          ],
        },
      ],
    };
    expect(acpConfigValueFor(both, "model", "model-a")).toBe("radium/model-a");
    expect(acpConfigValueFor(both, "model", "openai/model-a")).toBe("openai/model-a");
  });

  test("a radium choice wins a model-key match over an earlier native choice", () => {
    const dottedBoth: AcpConfig = {
      options: [
        {
          type: "select",
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "openai/gpt-5.6-luna",
          choices: [
            { value: "openai/gpt-5.6-luna", name: "GPT-5.6 Luna" },
            { value: "radium/gpt-5.6-luna", name: "GPT-5.6 Luna" },
          ],
        },
      ],
    };
    expect(acpConfigValueFor(dottedBoth, "model", "gpt-5-6-luna")).toBe("radium/gpt-5.6-luna");
  });

  test("slug mapping does not rewrite non-model selects", () => {
    const withThought: AcpConfig = {
      options: [
        {
          type: "select",
          id: "thought_level",
          name: "Thought level",
          category: "thought_level",
          currentValue: "other/low",
          choices: [
            { value: "other/low", name: "Low" },
            { value: "radium/low", name: "Radium Low" },
            { value: "other/gpt-5.6-luna", name: "Dotted" },
          ],
        },
      ],
    };
    expect(acpConfigValueFor(withThought, "thought_level", "low")).toBe("low");
    expect(acpConfigValueFor(withThought, "thought_level", "gpt-5-6-luna")).toBe("gpt-5-6-luna");
    expect(acpConfigValueFor(withThought, "thought_level", "other/low")).toBe("other/low");
  });

  test("a slug matches by model key when suffixes differ in punctuation", () => {
    const dotted: AcpConfig = {
      options: [
        {
          type: "select",
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "radium/gpt-5.6-luna",
          choices: [{ value: "radium/gpt-5.6-luna", name: "GPT-5.6 Luna" }],
        },
      ],
    };
    expect(acpConfigValueFor(dotted, "model", "gpt-5-6-luna")).toBe("radium/gpt-5.6-luna");
  });

  test("unknown options and unmatched values are returned unchanged", () => {
    expect(acpConfigValueFor(config, "missing", "model-b")).toBe("model-b");
    expect(acpConfigValueFor(config, "model", "nope")).toBe("nope");
    expect(acpConfigValueFor(undefined, "model", "model-b")).toBe("model-b");
    expect(acpConfigValueFor(null, "model", true)).toBe(true);
  });
});

describe("acpModelName", () => {
  test("strips the provider display segment from prefixed choices", () => {
    expect(acpModelName("radium/model-a", "Radium Gateway / Model A")).toBe("Model A");
    expect(acpModelName("openai/gpt-x", "OpenAI / GPT X")).toBe("GPT X");
  });

  test("leaves bare values and separator-free names unchanged", () => {
    expect(acpModelName("model-a", "Radium Gateway / Model A")).toBe("Radium Gateway / Model A");
    expect(acpModelName("radium/model-a", "Model A")).toBe("Model A");
    expect(acpModelName("radium/model-a", "radium/model-a")).toBe("radium/model-a");
  });
});
