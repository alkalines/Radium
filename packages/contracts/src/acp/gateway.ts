import { z } from "zod";

import type { AcpAgentDefinition } from "./contract";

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

/** Whether a definition offers its Gateway profile (`Agent · Gateway` in the picker). */
export function acpGatewayProfileOffered(
  definition: Pick<AcpAgentDefinition, "enabled" | "gateway">,
): boolean {
  return definition.enabled && !!definition.gateway?.enabled && definition.gateway.env.length > 0;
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
