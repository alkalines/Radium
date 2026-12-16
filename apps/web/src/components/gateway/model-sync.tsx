import type { WorkspaceProviderView as Provider } from "./model-manager-dialog";

/** Only show actionable listing results inside the provider's model dialog. */
export function ListingResult({ sync }: { sync: Provider["sync"] }) {
  if (!sync.supported) return null;
  const candidates = sync.candidates.length;
  return (
    <>
      {sync.lastSyncedAt && (
        <span className="block tabular-nums">
          {sync.assigned} assigned · {candidates} {candidates === 1 ? "candidate" : "candidates"}
        </span>
      )}
      {sync.lastError && (
        <span role="alert" className="block text-destructive">
          {sync.lastError.message}
        </span>
      )}
    </>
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
