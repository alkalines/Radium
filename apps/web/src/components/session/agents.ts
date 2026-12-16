import type { AcpBackend, AcpProfile, AcpSandboxReason } from "contracts/acp/contract";
import { acpGatewayProfileOffered, acpProvidersOfferGateway } from "contracts/acp/gateway";
import { isWorkerOnline } from "contracts/worker/presence";
import type { ProjectSummary } from "@/components/projects/project-glyph";
import type { RouterOutputs } from "@/lib/trpc";

/** Owner-only catalogs, shared by the draft and Run target picker. */
export type SessionWorker = RouterOutputs["workers"]["list"][number];
export type SessionAgentRow = RouterOutputs["acp"]["agents"][number];
export type SessionAgentDefinition = RouterOutputs["acp"]["definitions"][number];
export type SessionProject = ProjectSummary;

type BuiltInAgent = { id: string; name: string; protocol: "built-in" };
export type AcpSessionAgent = Pick<SessionAgentDefinition, "agentId" | "name" | "icon"> & {
  id: string;
  protocol: "acp";
  /** `gateway` runs the same harness with its model calls through the Radium Gateway. */
  profile: AcpProfile;
  /**
   * How a Gateway entry is established: `env` expands the definition's Gateway env rows on the
   * Worker; `redirect` configures the agent's advertised provider over ACP (no env rows).
   */
  gatewayForm?: "env" | "redirect";
  /** `sandbox` runs the harness inside a Docker Sandbox on the Worker; `host` runs it on the host. */
  backend: AcpBackend;
  installation?: SessionAgentRow;
};

/** The definition identifies a harness; its installation is only the selected Worker's report. */
export type SessionAgent = BuiltInAgent | AcpSessionAgent;
export type AgentAvailability =
  | "ready"
  | "needs_auth"
  | "unavailable"
  | "offline"
  | "no_worker"
  | "gateway_off"
  | "gateway_pending"
  | "sandbox_unavailable"
  | "sandbox_too_old"
  | "sandbox_binding_unavailable";

export const builtInAgent: BuiltInAgent = { id: "radium", name: "Radium", protocol: "built-in" };

const gatewayPrefix = "acp-gateway:";
const sandboxPrefix = "acp-sandbox:";
const gatewaySandboxPrefix = "acp-gateway-sandbox:";

/**
 * Every enabled definition stays visible, even without a Worker or a successful report. A
 * definition that offers the Gateway profile also gets a `<Name> · Gateway` entry; a definition
 * declaring a Docker Sandbox backend also gets its sandbox forms. Every prefixed id has its own
 * prefix, so none collides with `acp:<id>` or a legacy `acp:<worker>:<id>`.
 */
export function workspaceAgents(
  definitions: readonly SessionAgentDefinition[] | undefined,
  workerId: string | undefined,
  agentRows: readonly SessionAgentRow[] | undefined,
): SessionAgent[] {
  return [
    builtInAgent,
    ...(definitions ?? [])
      .filter((definition) => definition.enabled)
      .flatMap((definition): AcpSessionAgent[] => {
        const native: AcpSessionAgent = {
          id: `acp:${definition.agentId}`,
          protocol: "acp",
          profile: "native",
          backend: "host",
          agentId: definition.agentId,
          name: definition.name,
          icon: definition.icon,
          installation: agentRows?.find(
            (row) => row.workerId === workerId && row.agentId === definition.agentId,
          ),
        };
        const entries: AcpSessionAgent[] = [native];
        if (definition.sandbox) {
          entries.push({
            ...native,
            id: `${sandboxPrefix}${definition.agentId}`,
            backend: "sandbox",
            name: `${definition.name} · Sandbox`,
          });
        }
        // Redirect offering is report-based: any Worker's row offering Gateway (availability
        // re-checks per Worker), so a bare first row does not hide a capable later one.
        const reportedProviders =
          agentRows?.find(
            (row) => row.agentId === definition.agentId && acpProvidersOfferGateway(row.providers),
          )?.providers ?? native.installation?.providers;
        if (acpGatewayProfileOffered(definition, reportedProviders)) {
          const gateway: AcpSessionAgent = {
            ...native,
            id: `${gatewayPrefix}${definition.agentId}`,
            profile: "gateway",
            gatewayForm: definition.gateway?.env.length ? "env" : "redirect",
            name: `${definition.name} · Gateway`,
          };
          entries.push(gateway);
          if (definition.sandbox) {
            entries.push({
              ...gateway,
              id: `${gatewaySandboxPrefix}${definition.agentId}`,
              backend: "sandbox",
              name: `${definition.name} · Gateway · Sandbox`,
            });
          }
        }
        return entries;
      }),
  ];
}

/**
 * Presence wins over a stale installation's status; missing reports are unavailable online. The
 * Gateway profile follows the Worker's Gateway access, then the native report, where a missing
 * agent login does not matter because the Gateway key replaces it; a redirect-form entry also
 * needs this Worker's reported providers. A sandbox entry follows the report's own sandbox
 * availability instead of its host probe. The env-form Gateway+sandbox combo is always labelled
 * with the binding reason, so the Gateway key is never placed inside a sandbox by env; the
 * redirect form instead configures the provider over the ACP connection.
 */
export function agentAvailability(
  agent: SessionAgent,
  worker: SessionWorker | undefined,
  now: number,
  agentRows?: readonly SessionAgentRow[],
): AgentAvailability {
  if (agent.protocol === "built-in") return "ready";
  if (!worker) return "no_worker";
  if (agent.profile === "gateway") {
    if (worker.gateway.access === "off") return "gateway_off";
    if (worker.status === "active" && worker.gateway.access === "pending") return "gateway_pending";
  }
  if (worker.status !== "active" || !isWorkerOnline(worker.lastSeenAt, now)) return "offline";
  const installation = agentRows
    ? agentRows.find((row) => row.workerId === worker.workerId && row.agentId === agent.agentId)
    : agent.installation?.workerId === worker.workerId
      ? agent.installation
      : undefined;
  // A redirect entry is only available where this Worker's agent reported a Gateway protocol.
  if (agent.gatewayForm === "redirect" && !acpProvidersOfferGateway(installation?.providers))
    return "unavailable";
  if (agent.backend === "sandbox") return sandboxAvailability(agent, installation);
  if (installation?.status === "ready") return "ready";
  if (installation?.status === "needs_auth") {
    return agent.profile === "gateway" ? "ready" : "needs_auth";
  }
  return "unavailable";
}

/**
 * Sandbox availability from the chosen Worker's report: the report's own sandbox state decides,
 * never its host probe. An env-form Gateway+sandbox combo always reports the binding reason; a
 * redirect-form combo follows sandbox availability (the key travels over ACP stdio, never the
 * sandbox environment) — `agentAvailability` already required this Worker's providers report.
 */
function sandboxAvailability(
  agent: AcpSessionAgent,
  installation: SessionAgentRow | undefined,
): AgentAvailability {
  if (agent.profile === "gateway" && agent.gatewayForm !== "redirect")
    return "sandbox_binding_unavailable";
  if (installation?.sandbox?.available === true) return "ready";
  if (installation?.sandbox?.reason === "sandbox_too_old") return "sandbox_too_old";
  if (installation?.sandbox?.reason === "sandbox_binding_unavailable") {
    return "sandbox_binding_unavailable";
  }
  return "sandbox_unavailable";
}

/**
 * Actionable picker label for one fixed sandbox report reason. Reports never carry free text, so
 * each reason maps to what the owner can do about it.
 */
export function sandboxReasonLabel(reason: AcpSandboxReason | undefined): string {
  switch (reason) {
    case "sandbox_too_old":
      return "sbx too old on this Worker";
    case "sandbox_binding_unavailable":
      return "Credential binding unavailable";
    case "sandbox_create_failed":
      return "Sandbox could not be created on this Worker";
    case "sandbox_command_missing":
      return "In-sandbox command missing on this Worker";
    case "sandbox_kit_unconfigured":
      return "Sandbox kit not configured on this Worker";
    default:
      return "Install sbx on this Worker";
  }
}

/**
 * Whether the Agent list shows an entry. A Gateway entry (any backend) is hidden where Gateway
 * access is off: on the selected Worker, or, without one, on every active Worker.
 */
export function agentListed(
  agent: SessionAgent,
  worker: SessionWorker | undefined,
  workers: readonly SessionWorker[],
): boolean {
  if (agent.protocol === "built-in" || agent.profile === "native") return true;
  if (worker) return worker.gateway.access !== "off";
  return workers.some(
    (candidate) => candidate.status === "active" && candidate.gateway.access !== "off",
  );
}

export function firstReadyWorker(
  agent: SessionAgent,
  workers: readonly SessionWorker[],
  rows: readonly SessionAgentRow[] | undefined,
  now: number,
): SessionWorker | undefined {
  return workers.find((worker) => agentAvailability(agent, worker, now, rows) === "ready");
}

/** Accept old Worker-qualified ids without making Worker identity part of the new agent id. */
export function restoreAgentId(id: string): { id: string; workerId?: string } {
  if (id === "radium") return { id };
  for (const prefix of [gatewaySandboxPrefix, sandboxPrefix, gatewayPrefix]) {
    if (!id.startsWith(prefix)) continue;
    const agentId = id.slice(prefix.length);
    return agentId && !agentId.includes(":") ? { id } : { id: "radium" };
  }
  if (!id.startsWith("acp:")) return { id: "radium" };
  const parts = id.slice(4).split(":");
  if (parts.length === 1 && parts[0]) return { id };
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { id: `acp:${parts[1]}`, workerId: parts[0] };
  }
  return { id: "radium" };
}

/** Missing or disabled definitions fall back only after the definition catalog has loaded. */
export function sessionAgentById(id: string, agents: readonly SessionAgent[]): SessionAgent {
  return agents.find((agent) => agent.id === restoreAgentId(id).id) ?? builtInAgent;
}
