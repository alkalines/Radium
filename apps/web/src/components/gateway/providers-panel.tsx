import { SyncButton, SyncCaption } from "./model-sync";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  MoreHorizontalIcon,
  PlusIcon,
  RouteIcon,
  ChevronRightIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useTRPC } from "@/lib/use-trpc";
import { RADIUM_LOCAL_AI_SLUG } from "contracts/gateway/provider";

import { ImportProviderDialog } from "./import-provider-dialog";
import type { WorkspaceProviderView } from "./model-manager-dialog";
import { ProviderLogo } from "./provider-logo";
import { useGatewayRefresh } from "./use-gateway-refresh";

/**
 * Keeps `isLoading` reported as `true` for at least `minMs` once it ever starts,
 * so fast-resolving data does not produce a jarring skeleton flash. Returns
 * `false` from the first render if loading never started (e.g. warm cache).
 */
function useMinimumLoading(isLoading: boolean, minMs = 450): boolean {
  const [held, setHeld] = useState(isLoading);
  const startedAt = useRef<number | null>(isLoading ? Date.now() : null);

  useEffect(() => {
    if (isLoading) {
      if (startedAt.current === null) startedAt.current = Date.now();
      setHeld(true);
      return;
    }

    if (startedAt.current === null) {
      setHeld(false);
      return;
    }

    const remaining = minMs - (Date.now() - startedAt.current);
    if (remaining <= 0) {
      startedAt.current = null;
      setHeld(false);
      return;
    }

    const timeout = window.setTimeout(() => {
      startedAt.current = null;
      setHeld(false);
    }, remaining);
    return () => window.clearTimeout(timeout);
  }, [isLoading, minMs]);

  return held;
}

export function ProvidersPanel() {
  const { workspaceId } = useWorkspace();
  const trpc = useTRPC();
  const input = { workspace: workspaceId ?? "" };
  const options = { enabled: workspaceId !== undefined };
  const { data: providers } = useQuery(trpc.gateway.providers.list.queryOptions(input, options));
  const setEnabled = useMutation(
    trpc.gateway.providers.setEnabled.mutationOptions(useGatewayRefresh()),
  );

  const [importOpen, setImportOpen] = useState(false);

  const [deletingSlug, setDeletingSlug] = useState<string | null>(null);

  const showSkeleton = useMinimumLoading(providers === undefined);

  const importedSlugs = (providers ?? []).map((provider) => provider.slug);

  // Resolve dialog targets from live query data so edits reflect immediately.

  const deleting = providers?.find((provider) => provider.slug === deletingSlug) ?? null;

  async function toggle(slug: string, enabled: boolean) {
    try {
      if (!workspaceId) return;
      await setEnabled.mutateAsync({ workspace: workspaceId, slug, enabled });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update provider.");
    }
  }

  return (
    <>
      <WorkspacePageHeader
        title="Providers"
        description="Connect providers and sync their model listings."
        action={
          <Button onClick={() => setImportOpen(true)}>
            <PlusIcon data-icon="inline-start" />
            Add provider
          </Button>
        }
      />

      {showSkeleton || providers === undefined ? (
        <GroupList
          title="Providers"
          description="Turning off a provider stops routing and model sync for the whole workspace."
        >
          {[0, 1].map((placeholder) => (
            <RowBlock key={placeholder}>
              <Skeleton className="h-6" />
            </RowBlock>
          ))}
        </GroupList>
      ) : providers.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <RouteIcon />
            </EmptyMedia>
            <EmptyTitle>No providers yet</EmptyTitle>
            <EmptyDescription>
              Import a provider from models.dev — or add a custom one — to start routing requests.
            </EmptyDescription>
          </EmptyHeader>
          <Button onClick={() => setImportOpen(true)}>
            <PlusIcon data-icon="inline-start" />
            Add provider
          </Button>
        </Empty>
      ) : (
        <GroupList
          title="Providers"
          description="Turning off a provider stops routing and model sync for the whole workspace."
        >
          {providers.map((provider) => {
            const count =
              provider.slug === RADIUM_LOCAL_AI_SLUG
                ? new Set(provider.models.map((m) => m.model)).size
                : provider.models.length;
            return (
              <Row
                key={provider.id}
                data-disabled={!provider.enabled}
                className="flex-wrap data-[disabled=true]:opacity-60 [&>div:first-of-type]:min-w-36"
                leading={<ProviderLogo slug={provider.slug} className="size-8" />}
                title={provider.name}
                description={
                  provider.enabled ? <SyncCaption sync={provider.sync} /> : "Disabled for workspace"
                }
              >
                <Button variant="ghost" size="sm" asChild>
                  <Link
                    to="/gateway/$section"
                    params={{ section: "models" }}
                    search={{ provider: provider.slug }}
                    aria-label={`View models for ${provider.name}`}
                  >
                    <span className="tabular-nums">
                      {count} {count === 1 ? "model" : "models"}
                    </span>
                    <ChevronRightIcon data-icon="inline-end" />
                  </Link>
                </Button>
                <SyncButton provider={provider} />
                <Switch
                  disabled={setEnabled.isPending}
                  checked={provider.enabled}
                  onCheckedChange={(value) => toggle(provider.slug, value)}
                  aria-label={`${provider.enabled ? "Disable" : "Enable"} ${provider.name} for workspace`}
                />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-xs" aria-label={`${provider.name} actions`}>
                      <MoreHorizontalIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => setDeletingSlug(provider.slug)}
                    >
                      <Trash2Icon />
                      Delete provider
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </Row>
            );
          })}
        </GroupList>
      )}
      <ImportProviderDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        importedSlugs={importedSlugs}
        workspaceId={workspaceId}
      />

      <DeleteProviderDialog
        provider={deleting}
        workspaceId={workspaceId}
        onOpenChange={(open) => !open && setDeletingSlug(null)}
      />
    </>
  );
}

function DeleteProviderDialog({
  provider,
  workspaceId,
  onOpenChange,
}: {
  provider: WorkspaceProviderView | null;
  workspaceId: string | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const removeProvider = useMutation(
    trpc.gateway.providers.remove.mutationOptions(useGatewayRefresh()),
  );
  const [submitting, setSubmitting] = useState(false);

  async function confirm() {
    if (!provider || !workspaceId) return;
    setSubmitting(true);
    try {
      await removeProvider.mutateAsync({ workspace: workspaceId, slug: provider.slug });
      toast.success(`Deleted ${provider.name}.`);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete provider.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={provider !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Delete {provider?.name}?</DialogTitle>
          <DialogDescription>
            This removes the provider and any stored BYOK credentials for it. Models stay in the
            global catalogue and remain available through other providers.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:justify-between">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={confirm} disabled={submitting}>
            {submitting && <Spinner data-icon="inline-start" />}
            Delete provider
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
