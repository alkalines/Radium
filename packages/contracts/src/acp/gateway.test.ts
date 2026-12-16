import { describe, expect, test } from "bun:test";
import { acpAgentDefinitionError, type AcpAgentDefinition } from "./contract";
import {
  ACP_GATEWAY_API_TYPES,
  acpGatewayBaseUrl,
  acpGatewayProfileOffered,
  acpProvidersOfferGateway,
} from "./gateway";

const env = [{ name: "OPENAI_BASE_URL", value: "{{gateway.url}}" }];

function definition(gateway?: AcpAgentDefinition["gateway"]): AcpAgentDefinition {
  return {
    agentId: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: [],
    ...(gateway ? { gateway } : {}),
    enabled: true,
    source: "custom",
  };
}

const openaiProviders = [{ providerId: "openai", supported: ["openai"], required: false }];
const bedrockOnly = [{ providerId: "main", supported: ["bedrock", "vertex"], required: true }];
const requiredBedrockPlusOpenai = [
  { providerId: "main", supported: ["bedrock"], required: true },
  { providerId: "openai", supported: ["openai"], required: false },
];
const requiredOpenaiPlusBedrock = [
  { providerId: "main", supported: ["bedrock"], required: false },
  { providerId: "openai", supported: ["openai"], required: true },
];

describe("acpGatewayProfileOffered", () => {
  test("env-template form needs enabled Gateway with env rows", () => {
    expect(acpGatewayProfileOffered(definition({ enabled: true, env }))).toBe(true);
    expect(acpGatewayProfileOffered(definition({ enabled: false, env }))).toBe(false);
    expect(acpGatewayProfileOffered(definition())).toBe(false);
    expect(
      acpGatewayProfileOffered({ ...definition({ enabled: true, env }), enabled: false }),
    ).toBe(false);
  });

  test("redirect form needs enabled Gateway, no env rows, and a reported Gateway protocol", () => {
    const redirect = definition({ enabled: true, env: [] });
    expect(acpGatewayProfileOffered(redirect)).toBe(false);
    expect(acpGatewayProfileOffered(redirect, [])).toBe(false);
    expect(acpGatewayProfileOffered(redirect, bedrockOnly)).toBe(false);
    expect(acpGatewayProfileOffered(redirect, requiredBedrockPlusOpenai)).toBe(false);
    expect(acpGatewayProfileOffered(redirect, requiredOpenaiPlusBedrock)).toBe(true);
    expect(acpGatewayProfileOffered(redirect, openaiProviders)).toBe(true);
    expect(acpGatewayProfileOffered(definition({ enabled: false, env: [] }), openaiProviders)).toBe(
      false,
    );
  });

  test("a definition with env rows validates with or without rows when Gateway is enabled", () => {
    expect(acpAgentDefinitionError(definition({ enabled: true, env: [] }))).toBeNull();
    expect(acpAgentDefinitionError(definition({ enabled: true, env }))).toBeNull();
  });
});

describe("acpProvidersOfferGateway and acpGatewayBaseUrl", () => {
  test("only Gateway-served apiTypes count", () => {
    expect(ACP_GATEWAY_API_TYPES).toEqual(["openai", "anthropic"]);
    expect(acpProvidersOfferGateway(undefined)).toBe(false);
    expect(acpProvidersOfferGateway(bedrockOnly)).toBe(false);
    expect(
      acpProvidersOfferGateway([{ providerId: "main", supported: ["anthropic"], required: true }]),
    ).toBe(true);
    expect(acpProvidersOfferGateway(requiredBedrockPlusOpenai)).toBe(false);
    expect(acpProvidersOfferGateway(requiredOpenaiPlusBedrock)).toBe(true);
  });

  test("base URLs land both protocol suffix conventions on the unified namespace", () => {
    expect(acpGatewayBaseUrl("https://radium.example", "openai")).toBe(
      "https://radium.example/api/v1",
    );
    expect(acpGatewayBaseUrl("https://radium.example/", "anthropic")).toBe(
      "https://radium.example/api",
    );
  });
});
