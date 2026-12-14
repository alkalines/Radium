import { describe, expect, test } from "bun:test";
import type { AcpConfig } from "contracts/acp/contract";
import type { ModelOption } from "@/components/models/model-options";
import { acpGatewayDraftConfig, acpModelConfig } from "./config-controls";

const defaults: AcpConfig = {
  options: [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "native/one",
      choices: [
        { value: "native/one", name: "Native One" },
        { value: "native/two", name: "Native Two" },
      ],
    },
    {
      type: "select",
      id: "effort",
      name: "Effort",
      category: "thought_level",
      currentValue: "medium",
      choices: [{ value: "medium", name: "Medium" }],
    },
  ],
  modes: { currentModeId: "build", available: [{ id: "build", name: "Build" }] },
};

const gatewayModels: ModelOption[] = [
  { slug: "openai/gpt-a", name: "GPT A", author: null, providers: undefined },
  { slug: "anthropic/claude-b", name: "Claude B", author: null, providers: undefined },
];

describe("acpGatewayDraftConfig", () => {
  test("replaces model choices with Gateway models, keeping ids and other options", () => {
    const config = acpGatewayDraftConfig(defaults, gatewayModels);
    expect(config?.options[0]).toMatchObject({
      id: "model",
      category: "model",
      currentValue: "openai/gpt-a",
      choices: [
        { value: "openai/gpt-a", name: "GPT A" },
        { value: "anthropic/claude-b", name: "Claude B" },
      ],
    });
    expect(config?.options[1]).toEqual(defaults.options[1]);
    expect(config?.modes).toEqual(defaults.modes);
  });

  test("is undefined without reported defaults, a model option, or Gateway models", () => {
    expect(acpGatewayDraftConfig(undefined, gatewayModels)).toBeUndefined();
    expect(acpGatewayDraftConfig(defaults, [])).toBeUndefined();
    expect(acpGatewayDraftConfig({ options: [] }, gatewayModels)).toBeUndefined();
  });
});

describe("acpModelConfig provider display names", () => {
  test("strips the provider segment the agent puts in choice names", () => {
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
          ],
        },
      ],
    };
    const { models, selectedModel } = acpModelConfig(config);
    expect(models.map((model) => model.name)).toEqual(["Model A", "Model B"]);
    expect(selectedModel).toBe("model-a");
  });
});
