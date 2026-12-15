import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { toast } from "sonner";
import type { GlobalModel } from "contracts/gateway/models";
import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { formatTokens, formatPerMillion } from "./models-dev-catalogue";
import { ModelGroups } from "./model-groups";
import { Link, useSearch } from "@tanstack/react-router";
import { WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Spinner } from "@/components/ui/spinner";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useTRPC } from "@/lib/use-trpc";
import { OfferEditor, EditModelTiers, type WorkspaceProviderView } from "./model-manager-dialog";
import { OfferState, SyncButton, SyncCaption } from "./model-sync";
import { RegistrationDialog } from "./registration-dialog";
import { useGatewayRefresh } from "./use-gateway-refresh";

export function ModelsPanel() {
  const { workspaceId } = useWorkspace();
  const trpc = useTRPC();
  const input = { workspace: workspaceId ?? "" };
  const options = { enabled: Boolean(workspaceId) };
  const { provider: filter } = useSearch({ from: "/gateway/$section" });
  const models = useQuery(trpc.gateway.models.registered.queryOptions(input, options));
  const providers = useQuery(trpc.gateway.providers.list.queryOptions(input, options));
  const [detail, setDetail] = useState<GlobalModel>();
  const [register, setRegister] = useState(false);
  const [search, setSearch] = useState("");
  const selected = providers.data?.find((p) => p.slug === filter);
  const connections = useMemo(
    () => (selected ? [selected] : (providers.data ?? [])),
    [selected, providers.data],
  );

  if (models.error || providers.error) return <p role="alert">Could not load workspace models.</p>;
  if (!models.data || !providers.data || !workspaceId) return <Spinner />;
  return (
    <>
      <WorkspacePageHeader
        title="Models"
        description="Register models and manage the providers that serve them."
        action={
          <Button onClick={() => setRegister(true)}>
            <PlusIcon data-icon="inline-start" />
            Add model
          </Button>
        }
      />
      {selected && (
        <GroupList>
          <Row
            title={selected.name}
            description={
              selected.enabled ? <SyncCaption sync={selected.sync} /> : "Disabled for workspace"
            }
            className="flex-wrap"
          >
            <SyncButton provider={selected} />
            <Button variant="ghost" size="sm" asChild>
              <Link to="/gateway/$section" params={{ section: "models" }} search={{}}>
                All providers
              </Link>
            </Button>
          </Row>
        </GroupList>
      )}
      <Input
        placeholder="Search models and authors…"
        aria-label="Search models and authors"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <ModelGroups
        key={`${workspaceId}:${filter ?? ""}`}
        models={models.data}
        providers={connections}
        filtered={Boolean(selected)}
        search={search}
        details={setDetail}
      />
      {register && (
        <RegistrationDialog
          workspace={workspaceId}
          providers={providers.data}
          stored={models.data}
          close={() => setRegister(false)}
        />
      )}
      {detail && (
        <ModelDetail
          workspace={workspaceId}
          model={detail}
          registered={models.data.some((m) => m.slug === detail.slug && m.registered)}
          providers={connections}
          close={() => setDetail(undefined)}
        />
      )}
    </>
  );
}
function ModelDetail({
  registered,
  workspace,
  model,
  providers,
  close,
}: {
  workspace: string;
  model: GlobalModel;
  registered: boolean;
  providers: WorkspaceProviderView[];
  close: () => void;
}) {
  const trpc = useTRPC();
  const access = useMutation(
    trpc.gateway.providers.setModelEnabled.mutationOptions(useGatewayRefresh()),
  );
  const remove = useMutation(
    trpc.gateway.providers.removeModel.mutationOptions(useGatewayRefresh()),
  );
  const [edit, setEdit] = useState<string>();
  const editing = providers.find((p) => p.slug === edit);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-h-[85svh] overflow-y-auto sm:max-w-2xl">
        {editing?.npm === "radium-local-ai" && (
          <EditModelTiers
            modelId={model.slug}
            provider={editing}
            workspaceId={workspace}
            onBack={() => setEdit(undefined)}
          />
        )}
        {editing && editing.npm !== "radium-local-ai" && (
          <OfferEditor
            registered={model}
            provider={editing}
            workspaceId={workspace}
            onBack={() => setEdit(undefined)}
          />
        )}
        {!editing && (
          <>
            <DialogHeader>
              <DialogTitle>{model.name}</DialogTitle>
              <DialogDescription className="font-mono">{model.slug}</DialogDescription>
            </DialogHeader>
            <GroupList
              title="Provider access"
              description="Allow each provider to serve this model. Turning it off keeps the offer and its prices. Workspace settings take priority."
            >
              {!providers.length && (
                <RowBlock>Add a connection in Providers to offer this model.</RowBlock>
              )}
              {providers.map((provider) => {
                const offer = provider.models.find((m) => m.model === model.slug);
                const allowed = !provider.disabled_models?.includes(model.slug);
                return (
                  <RowBlock key={provider.id}>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="mr-auto">{provider.name}</span>
                      {!provider.enabled && (
                        <span className="text-xs text-muted-foreground">
                          Disabled for workspace
                        </span>
                      )}
                      {(offer || registered) && (
                        <label className="flex items-center gap-2 text-xs">
                          {allowed ? "Allowed" : "Disabled"}
                          <Switch
                            aria-label={`Allow ${provider.name} for ${model.name}`}
                            checked={allowed}
                            disabled={access.isPending}
                            onCheckedChange={(enabled) =>
                              access.mutate(
                                { workspace, model: model.slug, slug: provider.slug, enabled },
                                { onError: (error) => toast.error(error.message) },
                              )
                            }
                          />
                        </label>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {!offer && (
                        <span className="mr-auto text-xs text-muted-foreground">No offer</span>
                      )}
                      {provider.npm === "radium-local-ai" && offer && (
                        <Button size="sm" variant="outline" onClick={() => setEdit(provider.slug)}>
                          Edit tiers
                        </Button>
                      )}
                      {provider.npm !== "radium-local-ai" && (
                        <Button size="sm" variant="outline" onClick={() => setEdit(provider.slug)}>
                          {offer ? "Edit" : "Add offer"}
                        </Button>
                      )}
                      {offer && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={remove.isPending}
                          onClick={() =>
                            remove.mutate(
                              { workspace, slug: provider.slug, model: model.slug },
                              { onError: (error) => toast.error(error.message) },
                            )
                          }
                        >
                          Remove
                        </Button>
                      )}
                    </div>
                    {offer && (
                      <>
                        <span className="truncate font-mono text-xs">
                          {offer.upstream_model_id ?? offer.model}
                        </span>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                          <OfferState provider={provider} offer={offer} />
                          {offer.context > 0 && <span>{formatTokens(offer.context)} context</span>}
                          {offer.pricing.input && (
                            <span>{formatPerMillion(offer.pricing.input)} in</span>
                          )}
                          {offer.pricing.output && (
                            <span>{formatPerMillion(offer.pricing.output)} out</span>
                          )}
                        </div>
                      </>
                    )}
                  </RowBlock>
                );
              })}
            </GroupList>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
