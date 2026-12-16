import { AgentStatus, type RunState } from "@/components/agentic/agent-status";
import type { ProviderCredential } from "./credentials-dialog";

/** Connection availability is independent of the last listing attempt. */
export function ProviderStatus({
  enabled,
  connected,
  credentials,
  manage,
}: {
  enabled: boolean;
  connected: boolean;
  credentials?: Pick<ProviderCredential, "enabled">[];
  manage?: () => void;
}) {
  let state: RunState = "succeeded";
  let label = "Available";
  if (!enabled) {
    state = "idle";
    label = "Disabled";
  } else if (!connected || (credentials && !credentials.some((credential) => credential.enabled))) {
    state = "failed";
    label = "Unavailable";
  }
  if (credentials)
    label += ` · ${credentials.length} ${credentials.length === 1 ? "credential" : "credentials"}`;
  const status = <AgentStatus state={state} label={label} className="tabular-nums" />;
  if (!manage) return status;
  return (
    <button
      type="button"
      title="Manage credentials"
      aria-haspopup="dialog"
      className="inline-flex cursor-pointer rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      onClick={manage}
    >
      {status}
    </button>
  );
}
