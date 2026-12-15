import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useTRPC } from "@/lib/use-trpc";
import type { WorkspaceProviderView } from "./model-manager-dialog";
import { useGatewayRefresh } from "./use-gateway-refresh";

type Provider = WorkspaceProviderView;
export function SyncCaption({ sync }: { sync: Provider["sync"] }) {
  if (!sync.supported) return <>{!sync.connected && "Not connected · "}Manual offers only</>;
  return (
    <span className="whitespace-normal text-xs tabular-nums">
      {!sync.connected && "Not connected · "}
      {sync.lastSyncedAt
        ? `Last sync ${new Date(sync.lastSyncedAt).toLocaleString()} · ${sync.assigned} assigned · ${sync.candidates.length} candidate${sync.candidates.length === 1 ? "" : "s"}`
        : "Never synced"}
      {sync.lastError && (
        <span className="block text-destructive">
          {sync.lastError.message} {new Date(sync.lastError.at).toLocaleString()}
        </span>
      )}
      {sync.nextSyncAt && sync.connected && (
        <span className="block">Next sync {new Date(sync.nextSyncAt).toLocaleString()}</span>
      )}
    </span>
  );
}
export function SyncButton({ provider }: { provider: Provider }) {
  const { workspaceId } = useWorkspace();
  const trpc = useTRPC();
  const sync = useMutation(trpc.gateway.providers.syncModels.mutationOptions(useGatewayRefresh()));
  if (!provider.enabled || !provider.sync.supported) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={!provider.sync.connected || sync.isPending || !workspaceId}
      onClick={() => {
        if (workspaceId)
          sync.mutate(
            { workspace: workspaceId, slug: provider.slug },
            {
              onSuccess: (result) => toast.info(`Model sync: ${result}`),
              onError: (error) => toast.error(error.message),
            },
          );
      }}
    >
      Sync now
    </Button>
  );
}
export function OfferState({
  provider,
  offer,
}: {
  provider: Provider;
  offer: Provider["models"][number];
}) {
  const id = offer.upstream_model_id ?? offer.model;
  const manual = !provider.sync.supported || provider.sync.suppressedIds.includes(id);
  let status = offer.availability ? "Unavailable" : "Available";
  if (!provider.sync.connected) status = "Not connected";
  if (!provider.enabled || provider.disabled_models?.includes(offer.model))
    status = "Routing disabled";
  return (
    <span className="text-xs text-muted-foreground">
      {status}
      {manual ? " · Manually managed" : ""}
    </span>
  );
}
