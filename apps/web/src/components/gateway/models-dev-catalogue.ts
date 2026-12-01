import { useEffect, useState } from "react";

import { fetchModelsDev, type ModelsDevApi } from "contracts/gateway/models-dev";

/** Module-level cache so reopening dialogs doesn't refetch ~2 MB of catalogue. */
let catalogueCache: Promise<ModelsDevApi> | null = null;

/** Reuse an in-flight catalogue request and clear failed requests so they can be retried. */
export function loadCatalogue(): Promise<ModelsDevApi> {
  catalogueCache ??= fetchModelsDev().catch((error) => {
    catalogueCache = null;
    throw error;
  });
  return catalogueCache;
}

/**
 * Lazily load the shared models.dev catalogue once `enabled` becomes true.
 * Returns the catalogue, a load error, and a loading flag so consumers can
 * render their own states.
 */
export function useModelsDevCatalogue(enabled: boolean) {
  const [catalogue, setCatalogue] = useState<ModelsDevApi | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled || catalogue) return;
    let active = true;
    loadCatalogue()
      .then((data) => active && setCatalogue(data))
      .catch(
        (err: unknown) => active && setError(err instanceof Error ? err.message : String(err)),
      );
    return () => {
      active = false;
    };
  }, [enabled, catalogue]);

  return { catalogue, error, loading: enabled && !catalogue && !error };
}

/** Compact token count (e.g. `128K`, `1M`). */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 ? 1 : 0)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

/** Per-token price rendered per million; absent prices are not free. */
export function formatPerMillion(perToken: string): string {
  if (!perToken.trim()) return "Unknown";
  const value = Number(perToken) * 1_000_000;
  if (!Number.isFinite(value)) return "Unknown";
  if (value > 0 && value < 0.01) return "<$0.01/M";
  return `$${value.toFixed(2)}/M`;
}
