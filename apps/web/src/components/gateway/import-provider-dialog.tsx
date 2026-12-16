import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  ArrowLeftIcon,
  CheckIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { useTRPC } from "@/lib/use-trpc";
import { cn } from "@/lib/utils";
import {
  isSupportedNpm,
  type ModelsDevApi,
  type ModelsDevProvider,
} from "contracts/gateway/models-dev";
import {
  OPENAI_CODEX_SLUG,
  type ProviderNpm as AIProviderNpmPackage,
} from "contracts/gateway/provider";
import { useModelsDevCatalogue } from "./models-dev-catalogue";
import { CustomProviderForm } from "./custom-provider-form";
import { ProviderLogo } from "./provider-logo";
import { useGatewayRefresh } from "./use-gateway-refresh";

type SupportedProvider = ModelsDevProvider & {
  npm: AIProviderNpmPackage;
  catalogue_provider?: string;
  credential_type?: "api_key" | "oauth";
  oauth_flow?: string;
};

export function ImportProviderDialog({
  open,
  onOpenChange,
  importedSlugs,
  workspaceId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  importedSlugs: string[];
  workspaceId: string | undefined;
}) {
  const { catalogue, error: loadError } = useModelsDevCatalogue(open);
  const [selectedProvider, setSelectedProvider] = useState<SupportedProvider | null>(null);
  const [custom, setCustom] = useState(false);

  function reset() {
    setSelectedProvider(null);
    setCustom(false);
  }

  function done() {
    onOpenChange(false);
    reset();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) reset();
      }}
    >
      <DialogContent className="max-h-[85svh] gap-0 overflow-hidden p-0 sm:max-w-2xl">
        {custom ? (
          <CustomProviderForm
            importedSlugs={importedSlugs}
            workspaceId={workspaceId}
            onBack={() => setCustom(false)}
            onDone={done}
          />
        ) : selectedProvider ? (
          <ConfigureProvider
            provider={selectedProvider}
            alreadyImported={importedSlugs.includes(selectedProvider.id)}
            workspaceId={workspaceId}
            onBack={() => setSelectedProvider(null)}
            onDone={done}
          />
        ) : (
          <BrowseProviders
            catalogue={catalogue}
            loadError={loadError}
            importedSlugs={importedSlugs}
            onSelect={setSelectedProvider}
            onCustom={() => setCustom(true)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function BrowseProviders({
  catalogue,
  loadError,
  importedSlugs,
  onSelect,
  onCustom,
}: {
  catalogue: ModelsDevApi | null;
  loadError: string | null;
  importedSlugs: string[];
  onSelect: (provider: SupportedProvider) => void;
  onCustom: () => void;
}) {
  const [search, setSearch] = useState("");

  const providers = useMemo(() => {
    if (!catalogue) return [];
    const query = search.trim().toLowerCase();
    const openAI = catalogue.openai;
    const subscriptionProvider: SupportedProvider[] = openAI
      ? [
          {
            ...openAI,
            id: OPENAI_CODEX_SLUG,
            name: "ChatGPT Subscription",
            npm: "@opencoredev/loginwithchatgpt-ai",
            env: ["sessionCookie"],
            api: undefined,
            doc: "https://github.com/opencoredev/login-with-chatgpt",
            catalogue_provider: "openai",
            credential_type: "oauth",
            oauth_flow: "chatgpt-device",
          },
        ]
      : [];

    return [...subscriptionProvider, ...Object.values(catalogue)]
      .filter((provider) =>
        query ? `${provider.name} ${provider.id}`.toLowerCase().includes(query) : true,
      )
      .sort((a, b) => {
        if (a.id === OPENAI_CODEX_SLUG) return -1;
        if (b.id === OPENAI_CODEX_SLUG) return 1;
        const supported = Number(isSupportedNpm(b.npm)) - Number(isSupportedNpm(a.npm));
        return supported !== 0 ? supported : a.name.localeCompare(b.name);
      });
  }, [catalogue, search]);

  return (
    <>
      <DialogHeader className="p-6 pb-4">
        <DialogTitle>Add a provider</DialogTitle>
        <DialogDescription>
          Import a provider from models.dev. Only providers on a supported SDK can be connected.
        </DialogDescription>
      </DialogHeader>

      <div className="flex items-center gap-2 px-6 pb-4">
        <InputGroup className="flex-1">
          <InputGroupInput
            placeholder="Search providers…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
        </InputGroup>
        <Button variant="outline" onClick={onCustom}>
          <SlidersHorizontalIcon data-icon="inline-start" />
          Custom
        </Button>
      </div>

      <ScrollArea className="h-[50svh] border-t">
        {loadError ? (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <TriangleAlertIcon />
              </EmptyMedia>
              <EmptyTitle>Couldn’t reach models.dev</EmptyTitle>
              <EmptyDescription>{loadError}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : !catalogue ? (
          <div className="flex h-[40svh] items-center justify-center text-muted-foreground">
            <Spinner /> <span className="ml-2 text-sm">Loading catalogue…</span>
          </div>
        ) : (
          <div className="flex flex-col p-2">
            {providers.map((provider) => {
              const supported = isSupportedNpm(provider.npm);
              const imported = importedSlugs.includes(provider.id);
              const modelCount = Object.keys(provider.models ?? {}).length;

              return (
                <button
                  key={provider.id}
                  type="button"
                  disabled={!supported || imported}
                  onClick={() => supported && onSelect(provider as SupportedProvider)}
                  className={cn(
                    "flex items-center gap-3 rounded-md px-3 py-2.5 text-left transition-colors",
                    supported ? "hover:bg-accent" : "cursor-not-allowed opacity-50",
                  )}
                >
                  <ProviderLogo slug={provider.id} className="size-7" />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{provider.name}</span>
                      {imported && (
                        <Badge variant="secondary" className="gap-1">
                          <CheckIcon className="size-3" /> Imported
                        </Badge>
                      )}
                    </div>
                    <span className="truncate text-xs text-muted-foreground">
                      {provider.npm ?? "no SDK"} · {modelCount} models
                    </span>
                  </div>
                  {!supported && <Badge variant="outline">Unsupported</Badge>}
                </button>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </>
  );
}

function ConfigureProvider({
  provider,
  alreadyImported,
  workspaceId,
  onBack,
  onDone,
}: {
  provider: SupportedProvider;
  alreadyImported: boolean;
  workspaceId: string | undefined;
  onBack: () => void;
  onDone: () => void;
}) {
  const trpc = useTRPC();
  const refresh = useGatewayRefresh();
  const importProvider = useMutation(trpc.gateway.providers.import.mutationOptions(refresh));
  const createCredential = useMutation(trpc.gateway.credentials.create.mutationOptions(refresh));

  const sync = useMutation(trpc.gateway.providers.syncModels.mutationOptions(refresh));
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [addKeyNow, setAddKeyNow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [importCompleted, setImportCompleted] = useState(false);
  async function submit() {
    if (!workspaceId) return;
    setSubmitting(true);
    try {
      // A retry after a partial import skips only the completed import step; the credential
      // creation and model sync below still run.
      if (!alreadyImported && !importCompleted) {
        await importProvider.mutateAsync({
          workspace: workspaceId,
          provider: {
            slug: provider.id,
            name: provider.name,
            npm: provider.npm,
            env: provider.env ?? [],
            catalogue_provider: provider.catalogue_provider ?? provider.id,
            credential_type: provider.credential_type,
            oauth_flow: provider.oauth_flow,
            doc: provider.doc,
            api: provider.api,
            enabled: true,
          },
          models: [],
        });
        setImportCompleted(true);
      }

      if (provider.credential_type !== "oauth" && addKeyNow && (provider.env?.length ?? 0) > 0) {
        await createCredential.mutateAsync({
          workspace: workspaceId,
          provider: provider.id,
          values: credentials,
        });
        await sync.mutateAsync({ workspace: workspaceId, slug: provider.id });
      }

      toast.success(`Added ${provider.name}.`);
      onDone();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to import provider.");
    } finally {
      setSubmitting(false);
    }
  }

  const envVars = provider.env ?? [];
  const credentialsComplete = envVars.every((name) => credentials[name]?.trim());

  return (
    <>
      <DialogHeader className="p-6 pb-4">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" onClick={onBack} aria-label="Back">
            <ArrowLeftIcon />
          </Button>
          <ProviderLogo slug={provider.id} className="size-8" />
          <div className="flex flex-col">
            <DialogTitle className="flex items-center gap-2">
              {provider.name}
              {alreadyImported && <Badge variant="secondary">Re-import</Badge>}
            </DialogTitle>
            <DialogDescription>
              {provider.credential_type === "oauth"
                ? "Add offers manually after connecting."
                : "Sync assigns listed models after you connect a credential."}
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <div className="max-h-[55svh] overflow-auto px-6 pb-4">
        <FieldGroup>
          {provider.credential_type === "oauth" ? (
            <Field>
              <FieldLabel>Subscription authentication</FieldLabel>
              <p className="text-sm text-muted-foreground">
                Import the provider first, then connect your ChatGPT plan from Providers using
                OpenAI's device-code flow.
              </p>
            </Field>
          ) : envVars.length > 0 ? (
            <>
              <Separator />
              <Field orientation="horizontal">
                <Checkbox
                  id="add-key-now"
                  checked={addKeyNow}
                  onCheckedChange={(value) => setAddKeyNow(value === true)}
                  disabled={!workspaceId}
                />
                <FieldLabel htmlFor="add-key-now" className="font-normal">
                  Add my API key now (BYOK)
                  {!workspaceId && " — requires a workspace"}
                </FieldLabel>
              </Field>
              {addKeyNow &&
                envVars.map((name) => (
                  <Field key={name}>
                    <FieldLabel htmlFor={`env-${name}`}>{name}</FieldLabel>
                    <Input
                      id={`env-${name}`}
                      type="password"
                      autoComplete="off"
                      placeholder={`Enter ${name}`}
                      value={credentials[name] ?? ""}
                      onChange={(event) =>
                        setCredentials((prev) => ({ ...prev, [name]: event.target.value }))
                      }
                    />
                  </Field>
                ))}
            </>
          ) : null}
        </FieldGroup>
      </div>

      <DialogFooter className="border-t p-4">
        <Button variant="outline" onClick={onBack} disabled={submitting}>
          Back
        </Button>
        <Button onClick={submit} disabled={submitting || (addKeyNow && !credentialsComplete)}>
          {submitting && <Spinner data-icon="inline-start" />}
          Add provider
        </Button>
      </DialogFooter>
    </>
  );
}
