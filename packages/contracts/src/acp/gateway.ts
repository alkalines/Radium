import { z } from "zod";

import type { AcpAgentDefinition, AcpProviderReport } from "./contract";

/*
 * Gateway launch profile of an ACP agent (docs/deprecated/ACP/Agents.md "Gateway mode"): environment
 * templates the Worker expands locally with its Gateway URL, key and the workspace's models.
 * The placeholders themselves are `ACP_GATEWAY_PLACEHOLDERS` in `./contract`.
 */

export type AcpGatewayModel = { slug: string; name: string; context?: number; output?: number };
export type AcpGatewayValues = { url: string; key: string; models: AcpGatewayModel[] };

/**
 * Fills a Gateway environment's placeholders on the Worker: `{{gateway.key}}` never leaves the
 * Worker, and unknown placeholders stay as written (definitions are validated on save).
 */
export function expandGatewayEnv(
  env: { name: string; value: string }[],
  values: AcpGatewayValues,
): { name: string; value: string }[] {
  const models = Object.fromEntries(
    values.models.map((model) => [
      model.slug,
      {
        name: model.name,
        ...(model.context !== undefined && model.output !== undefined
          ? { limit: { context: model.context, output: model.output } }
          : {}),
      },
    ]),
  );
  const replacements = {
    "gateway.url": values.url,
    "gateway.key": values.key,
    "gateway.models": JSON.stringify(models),
    "gateway.model": values.models[0]?.slug ?? "",
  };
  return env.map(({ name, value }) => ({
    name,
    value: value.replace(
      /\{\{([^{}]*)\}\}/g,
      (placeholder, key: string) => replacements[key as keyof typeof replacements] ?? placeholder,
    ),
  }));
}

/**
 * Protocol types the Gateway serves for provider redirect. Agents append their own suffixes
 * to the base URL (OpenAI clients append `/responses` and `/models`; Anthropic clients append
 * `/v1/messages` and `/v1/models`), which is why the base map below differs per type.
 */
export const ACP_GATEWAY_API_TYPES = ["openai", "anthropic"] as const;
export type AcpGatewayApiType = (typeof ACP_GATEWAY_API_TYPES)[number];

/** Whether `apiType` names a Gateway-served redirect protocol. */
export function acpGatewayApiType(apiType: string): apiType is AcpGatewayApiType {
  return (ACP_GATEWAY_API_TYPES as readonly string[]).includes(apiType);
}

/**
 * Whether a reported providers list supports provider redirect to the Gateway. A required
 * provider that supports neither Gateway protocol cannot be redirected (it would stay enabled
 * on its native config), so it vetoes the offer even when another provider qualifies — the
 * same rule the Worker enforces in `redirectProviderToGateway`.
 */
export function acpProvidersOfferGateway(
  providers: readonly AcpProviderReport[] | undefined,
): boolean {
  if (!providers?.some((provider) => provider.supported.some(acpGatewayApiType))) return false;
  return !providers.some(
    (provider) => provider.required && !provider.supported.some(acpGatewayApiType),
  );
}

/**
 * The base URL the Worker sets for one redirect protocol: `openai` agents append `/responses`
 * and `/models` to the unified `/api/v1` namespace, while `anthropic` agents append `/v1/...`
 * to the origin, landing on the same namespace. `origin` is the Worker's Gateway origin.
 */
export function acpGatewayBaseUrl(origin: string, apiType: AcpGatewayApiType): string {
  const base = origin.replace(/\/+$/, "");
  return apiType === "openai" ? `${base}/api/v1` : `${base}/api`;
}

/**
 * Whether a definition offers its Gateway profile (`Agent · Gateway` in the picker): the
 * environment-template form from its own Gateway env rows, or the provider-redirect form when
 * the reporting Worker's agent advertises a Gateway-served provider protocol. Without reported
 * providers only the env form is offered.
 */
export function acpGatewayProfileOffered(
  definition: Pick<AcpAgentDefinition, "enabled" | "gateway">,
  providers?: readonly AcpProviderReport[],
): boolean {
  if (!definition.enabled || !definition.gateway?.enabled) return false;
  return definition.gateway.env.length > 0 || acpProvidersOfferGateway(providers);
}

const openCode = [
  {
    name: "OPENCODE_CONFIG_CONTENT",
    value:
      '{"enabled_providers":["radium"],"provider":{"radium":{"name":"Radium Gateway","npm":"@ai-sdk/openai-compatible","options":{"baseURL":"{{gateway.url}}","apiKey":"{{gateway.key}}"},"models":{{gateway.models}}}}}',
  },
];

/** Verified Gateway environments of registry agents, prefilled on Add/Set up. */
export const ACP_GATEWAY_TEMPLATES: Readonly<
  Record<string, readonly { name: string; value: string }[]>
> = { opencode: openCode, "opencode-v2": openCode };

/** A Worker's Gateway access (`workers.gateway_access`). */
export const acpGatewayAccessSchema = z.enum(["off", "pending", "active"]);
export type AcpGatewayAccess = z.infer<typeof acpGatewayAccessSchema>;
