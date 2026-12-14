import type { ClientConnection, InitializeResponse } from "@agentclientprotocol/sdk";
import type {
  DisableProviderRequest,
  ListProvidersRequest,
  ListProvidersResponse,
  ProviderInfo,
  SetProviderRequest,
} from "@agentclientprotocol/sdk/unstable";
import type { AcpProviderReport } from "contracts/acp/contract";
import { acpGatewayBaseUrl, type AcpGatewayApiType } from "contracts/acp/gateway";

/*
 * ACP configurable providers (`providers/list|set|disable`, still unstable upstream as of the
 * 2026-12 docs): the only place the Worker speaks them, typed against the SDK's unstable wire
 * schema and called only when the agent advertised `agentCapabilities.providers`. The Gateway
 * key travels in `providers/set` headers over this stdio connection only — never in the agent
 * environment, launch arguments, reports or logs — so nothing here may log request params.
 */

/** Most providers one list response may contribute to a report. */
const PROVIDERS_MAX = 32;
/** Bounds for one reported provider id or protocol name. */
const PROVIDER_FIELD_MAX = 128;
/** How long one provider-configuration call may take before the spawn fails explicitly. */
const PROVIDER_CALL_TIMEOUT_MS = 15_000;

/** Whether an initialize response advertised `agentCapabilities.providers` (unstable field). */
export function providersAdvertised(response: InitializeResponse): boolean {
  const capabilities: unknown = response.agentCapabilities;
  if (capabilities === null || typeof capabilities !== "object") return false;
  if (!("providers" in capabilities)) return false;
  return capabilities.providers != null;
}

/** Race one provider call against its timeout, clearing the timer either way. */
async function callWithTimeout<T>(call: Promise<T>, ms: number): Promise<T> {
  const timer = Promise.withResolvers<never>();
  const handle = setTimeout(() => timer.reject(new Error("Provider call timed out")), ms);
  try {
    return await Promise.race([call, timer.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/** Bound one untrusted `providers/list` entry into the report shape; `null` drops it. */
function providerReport(entry: ProviderInfo): AcpProviderReport | null {
  const { providerId, supported, required } = entry;
  if (
    typeof providerId !== "string" ||
    providerId.length === 0 ||
    providerId.length > PROVIDER_FIELD_MAX ||
    providerId.includes("\0") ||
    !Array.isArray(supported) ||
    typeof required !== "boolean"
  )
    return null;
  const protocols = supported.filter(
    (apiType): apiType is string =>
      typeof apiType === "string" && apiType.length > 0 && apiType.length <= PROVIDER_FIELD_MAX,
  );
  if (protocols.length !== supported.length) return null;
  return { providerId, supported: [...new Set(protocols)].slice(0, 16), required };
}

/** List an agent's providers over its ACP connection, bounded to the report shape. */
export async function listProviders(
  connection: ClientConnection,
  timeoutMs: number = PROVIDER_CALL_TIMEOUT_MS,
): Promise<AcpProviderReport[]> {
  const response = await callWithTimeout(
    connection.agent.request<ListProvidersResponse, ListProvidersRequest>("providers/list", {}),
    timeoutMs,
  );
  if (!Array.isArray(response.providers)) return [];
  return response.providers.slice(0, PROVIDERS_MAX).flatMap((entry) => {
    const report = providerReport(entry);
    return report ? [report] : [];
  });
}

/** Best-effort probe-time listing: an agent that cannot list providers reports none. */
export async function probeProviders(connection: ClientConnection): Promise<AcpProviderReport[]> {
  try {
    return await listProviders(connection);
  } catch {
    return [];
  }
}

/**
 * Redirect one providers-capable agent process to the Gateway: set the first provider that
 * supports a Gateway protocol (required providers first, `openai` before `anthropic` when a
 * provider supports both), then disable every other non-required provider. Throws a fixed
 * reason — never carrying header values — when the redirect cannot be guaranteed, so the
 * caller fails the spawn instead of running the agent on its native provider.
 */
export async function redirectProviderToGateway(
  connection: ClientConnection,
  options: { origin: string; key: string },
): Promise<void> {
  let listed: AcpProviderReport[];
  try {
    listed = await listProviders(connection);
  } catch {
    throw new Error("The agent's providers could not be listed for the Gateway profile.");
  }
  const candidates = listed.flatMap((provider) => {
    let apiType: AcpGatewayApiType | undefined;
    if (provider.supported.includes("openai")) apiType = "openai";
    else if (provider.supported.includes("anthropic")) apiType = "anthropic";
    return apiType ? [{ provider, apiType }] : [];
  });
  if (candidates.length === 0)
    throw new Error("The agent offers no provider the Gateway can serve.");
  // A required provider that cannot be redirected stays enabled on its native config.
  if (
    listed.some((provider) => provider.required && !candidates.some((c) => c.provider === provider))
  )
    throw new Error("A required provider cannot be redirected to the Gateway.");
  candidates.sort((a, b) => Number(b.provider.required) - Number(a.provider.required));
  const chosen = candidates[0]!;
  const headers = { Authorization: `Bearer ${options.key}`, "x-api-key": options.key };
  try {
    await callWithTimeout(
      connection.agent.request<unknown, SetProviderRequest>("providers/set", {
        providerId: chosen.provider.providerId,
        apiType: chosen.apiType,
        baseUrl: acpGatewayBaseUrl(options.origin, chosen.apiType),
        headers,
      }),
      PROVIDER_CALL_TIMEOUT_MS,
    );
  } catch {
    throw new Error("The agent rejected the Gateway provider configuration.");
  }
  for (const provider of listed) {
    if (provider.providerId === chosen.provider.providerId || provider.required) continue;
    try {
      await callWithTimeout(
        connection.agent.request<unknown, DisableProviderRequest>("providers/disable", {
          providerId: provider.providerId,
        }),
        PROVIDER_CALL_TIMEOUT_MS,
      );
    } catch {
      throw new Error("The agent could not disable its other providers for the Gateway profile.");
    }
  }
}
