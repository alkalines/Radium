import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { mapModelsDevModel } from "contracts/gateway/models-dev";
import { modelTypeSchema, type GlobalModel } from "contracts/gateway/models";
import { ModelAuthorLogo, ProviderLogos } from "@/components/models/model-list";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldGroup, FieldDescription } from "@/components/ui/field";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useTRPC } from "@/lib/use-trpc";
import { modelChoices, catalogueView, type WizardChoice } from "./model-choices";
import {
  providerDrafts,
  registrationDraft,
  reviewedProvider,
  validDraft,
  type ProviderDraft,
} from "./registration-draft";
import { ProviderChoices, ReviewProviders } from "./registration-providers";
import type { WorkspaceProviderView } from "./model-manager-dialog";
import { useGatewayRefresh } from "./use-gateway-refresh";
import { useModelsDevCatalogue } from "./models-dev-catalogue";

type Author = GlobalModel["author"];
type RegistrationProps = {
  providers: WorkspaceProviderView[];
  stored: GlobalModel[];
  close: () => void;
};
export function RegistrationDialog({
  workspace,
  ...props
}: RegistrationProps & { workspace: string }) {
  const trpc = useTRPC();
  const register = useMutation(trpc.gateway.models.register.mutationOptions(useGatewayRefresh()));
  const existing = useQuery(trpc.gateway.models.authors.queryOptions({ workspace }));
  const listings = useQuery(trpc.gateway.models.listings.queryOptions({ workspace }));
  const { catalogue, error, loading } = useModelsDevCatalogue(true);
  const choices = useMemo(
    () => modelChoices(catalogue ?? {}, props.providers, listings.data, props.stored),
    [catalogue, props.providers, listings.data, props.stored],
  );
  return (
    <RegistrationForm
      {...props}
      choices={choices}
      loading={loading || listings.isLoading}
      catalogueError={Boolean(error)}
      listingError={Boolean(listings.error)}
      authorsInCatalogue={existing.data ?? []}
      pending={register.isPending}
      submit={(model, rows) =>
        register.mutate(
          { workspace, model, providers: rows.map(reviewedProvider) },
          { onSuccess: props.close, onError: (err) => toast.error(err.message) },
        )
      }
    />
  );
}

const steps = ["Model", "Configure", "Providers", "Review"];
/** All steps are drafts until confirmation. Going back keeps connection-specific edits. */
export function RegistrationForm({
  choices,
  providers,
  stored,
  close,
  authorsInCatalogue,
  pending,
  submit,
  loading,
  catalogueError,
  listingError,
}: RegistrationProps & {
  choices: WizardChoice[];
  authorsInCatalogue: Author[];
  pending: boolean;
  loading: boolean;
  catalogueError: boolean;
  listingError: boolean;
  submit: (model: GlobalModel, rows: ProviderDraft[]) => void;
}) {
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<string>();
  const [draft, setDraft] = useState<GlobalModel>();
  const [author, setAuthor] = useState<Author>();
  const [filter, setFilter] = useState<Author>();
  const [rows, setRows] = useState<ProviderDraft[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [unconfigured, setUnconfigured] = useState(false);
  const catalogue = useMemo(
    () => catalogueView(choices, providers, unavailable, unconfigured),
    [choices, providers, unavailable, unconfigured],
  );
  const choice = catalogue.find((c) => c.model.slug === picked);
  const configured = registrationDraft(draft, author);
  const existing = stored.find((m) => m.slug === configured?.slug);
  const model = existing ?? configured;
  const authors = useMemo(
    () => [...new Map(catalogue.map(({ model }) => [model.author.slug, model.author])).values()],
    [catalogue],
  );
  function select(next: WizardChoice | undefined) {
    if (!next && !picked && draft) {
      setStep(1);
      return;
    }
    const base = next?.model ?? { ...mapModelsDevModel("", { id: "", name: "" }).global, slug: "" };
    const known = stored.find((m) => m.slug === base.slug);
    setPicked(next?.model.slug);
    setDraft(known ?? base);
    setAuthor(known?.author ?? next?.model.author ?? filter);
    setRows([]);
    if (!next) setStep(1);
  }
  function advance() {
    if (step === 0) {
      if (!draft) select(choice);
      setStep(1);
      return;
    }
    if (!model) return;
    if (step === 1) {
      const next = providerDrafts(providers, model, choice);
      setRows(
        next.map(
          (row) =>
            rows.find(
              (prev) => prev.provider.slug === row.provider.slug && prev.offer.model === model.slug,
            ) ?? row,
        ),
      );
    }
    if (step === 3) submit(model, rows);
    else setStep(step + 1);
  }
  const canProceed = canAdvance(step, choice, loading, model, rows);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add model</DialogTitle>
          <DialogDescription>
            Choose a model, check its settings and decide which providers can serve it.
          </DialogDescription>
        </DialogHeader>
        <p className="text-xs text-muted-foreground tabular-nums">
          Step {step + 1} of 4 · {steps[step]}
        </p>
        {step === 0 && (
          <>
            <AuthorPicker
              authors={authors}
              author={filter}
              filter={(lab) => {
                setFilter(lab);
                setPicked(undefined);
                setDraft(undefined);
              }}
            />
            <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
              <label className="flex items-center gap-2">
                <Switch
                  aria-label="Show unavailable models"
                  checked={unavailable}
                  onCheckedChange={(value) => {
                    setUnavailable(value);
                    setFilter(undefined);
                  }}
                />
                Show unavailable models
              </label>
              <label className="flex items-center gap-2">
                <Switch
                  aria-label="Show unconfigured providers"
                  checked={unconfigured}
                  onCheckedChange={setUnconfigured}
                />
                Show unconfigured providers
              </label>
            </div>
            <ModelPicker
              choices={catalogue}
              filter={filter}
              selected={choice}
              select={select}
              loading={loading}
              catalogueError={catalogueError}
              listingError={listingError}
            />
          </>
        )}
        {step === 1 && draft && (
          <>
            <AuthorPicker
              author={author}
              authors={authorsInCatalogue}
              change={setAuthor}
              filter={setAuthor}
            />
            <Configuration draft={draft} change={setDraft} existing={existing} />
            {!author?.name || !author.slug ? (
              <FieldDescription>Choose or create an author to continue.</FieldDescription>
            ) : (
              <FieldDescription>
                Gateway ID:{" "}
                <span className="font-mono">{model?.slug ?? "Enter a valid name and ID"}</span>
              </FieldDescription>
            )}
          </>
        )}
        {step === 2 && <ProviderChoices rows={rows} change={setRows} />}
        {step === 3 && model && (
          <>
            <div className="flex items-center gap-2 text-sm">
              <ModelAuthorLogo author={model.author} />
              <span className="text-muted-foreground">{model.author.name}</span>
              <span className="font-medium">{model.name}</span>
            </div>
            <p className="break-all text-sm">
              <span className="font-mono">{model.slug}</span> · {model.type}
            </p>
            <ReviewProviders rows={rows} />
          </>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={close}>
            Cancel
          </Button>
          {step > 0 && (
            <Button variant="outline" disabled={pending} onClick={() => setStep(step - 1)}>
              Back
            </Button>
          )}
          <Button disabled={!canProceed || pending} onClick={advance}>
            {step === 3 ? "Add model" : "Continue"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ModelPicker({
  choices,
  filter,
  selected,
  select,
  loading,
  catalogueError,
  listingError,
}: {
  choices: WizardChoice[];
  filter?: Author;
  selected?: WizardChoice;
  select: (choice?: WizardChoice) => void;
  loading: boolean;
  catalogueError: boolean;
  listingError: boolean;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(60);
  const search = query.trim().toLowerCase();
  const visible = choices.filter(
    ({ model, providers, native }) =>
      (!filter || model.author.slug === filter.slug) &&
      (!search ||
        `${model.slug} ${model.name} ${model.author.name}`.toLowerCase().includes(search) ||
        providers.some((p) => p.name.toLowerCase().includes(search)) ||
        [...native.values()].some((item) => item.upstreamId.toLowerCase().includes(search))),
  );
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="model-search">Catalogue and provider listings</FieldLabel>
        <Input
          id="model-search"
          placeholder="Search models, authors or providers…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(60);
          }}
        />
        {loading && <FieldDescription>Loading suggestions…</FieldDescription>}
        {catalogueError && (
          <FieldDescription>
            Couldn’t load models.dev. You can still use provider listings or enter a custom model.
          </FieldDescription>
        )}
        {listingError && (
          <FieldDescription>
            Couldn’t load full provider listings. Check provider IDs before saving.
          </FieldDescription>
        )}
        {selected && <FieldDescription>Selected: {selected.model.name}</FieldDescription>}
        <div className="flex max-h-[34svh] min-w-0 flex-col overflow-auto">
          {!loading && !visible.length && <FieldDescription>No matching models.</FieldDescription>}
          {visible.slice(0, limit).map((c) => (
            <Button
              key={c.model.slug}
              variant={c === selected ? "secondary" : "ghost"}
              aria-pressed={c === selected}
              className="justify-start"
              onClick={() => select(c)}
            >
              <ModelAuthorLogo author={c.model.author} />
              <span className="mr-auto truncate">
                <span className="text-muted-foreground">{c.model.author.name}: </span>
                {c.model.name}
              </span>
              <span className="max-w-24 overflow-hidden">
                {c.providers.length > 0 && <ProviderLogos providers={c.providers} />}
              </span>
            </Button>
          ))}
          {visible.length > limit && (
            <Button variant="ghost" onClick={() => setLimit(limit + 60)}>
              Show more
            </Button>
          )}
        </div>
      </Field>
      <Button variant="outline" onClick={() => select()}>
        Custom model
      </Button>
    </FieldGroup>
  );
}

function Configuration({
  draft,
  change,
  existing,
}: {
  draft: GlobalModel;
  change: (model: GlobalModel) => void;
  existing?: GlobalModel;
}) {
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="model-name">Model name</FieldLabel>
        <Input
          id="model-name"
          value={draft.name}
          maxLength={256}
          onChange={(e) => change({ ...draft, name: e.target.value })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="model-id">Model ID</FieldLabel>
        <Input
          id="model-id"
          value={draft.slug}
          maxLength={256}
          placeholder="lab/model-v1"
          onChange={(e) => change({ ...draft, slug: e.target.value })}
        />
        <FieldDescription>
          Clients use this ID. Each provider can use a different ID.
        </FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="model-type">Model type</FieldLabel>
        <Select
          value={draft.type}
          onValueChange={(value) => change({ ...draft, type: modelTypeSchema.parse(value) })}
        >
          <SelectTrigger id="model-type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {modelTypeSchema.options.map((type) => (
                <SelectItem key={type} value={type}>
                  {type}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>
      <Field orientation="horizontal">
        <FieldLabel htmlFor="model-reasoning">Supports reasoning</FieldLabel>
        <Switch
          id="model-reasoning"
          checked={draft.reasoning}
          onCheckedChange={(reasoning) => change({ ...draft, reasoning })}
        />
      </Field>
      {existing && (
        <FieldDescription>
          This ID already belongs to {existing.author.name} · {existing.name} ({existing.type}). Its
          saved metadata will be used. Choose a new ID to change it.
        </FieldDescription>
      )}
    </FieldGroup>
  );
}
function AuthorPicker({
  author,
  authors,
  change,
  filter,
}: {
  author?: Author;
  authors: Author[];
  change?: (author: Author) => void;
  filter: (author?: Author) => void;
}) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const matches = (lab: Author) =>
    `${lab.slug} ${lab.name}`.toLowerCase().includes(search.toLowerCase());
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" className="justify-start">
          Authors · {author?.name || (change ? "Choose or create" : "All")}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-[70svh] overflow-y-auto">
        <Input
          aria-label="Search authors"
          placeholder="Search authors…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="flex max-h-36 shrink-0 flex-col overflow-auto">
          {!change && (
            <Button
              variant="ghost"
              onClick={() => {
                filter();
                setOpen(false);
              }}
            >
              All authors
            </Button>
          )}
          {authors.filter(matches).map((lab) => (
            <Button
              key={lab.slug}
              variant="ghost"
              className="justify-start"
              onClick={() => {
                filter(lab);
                setOpen(false);
              }}
            >
              <ModelAuthorLogo author={lab} />
              {lab.name}
            </Button>
          ))}
        </div>
        {change && (
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="lab-name">Author name</FieldLabel>
              <Input
                id="lab-name"
                value={author?.name ?? ""}
                onChange={(e) => change({ name: e.target.value, slug: author?.slug ?? "" })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="lab-slug">Author slug</FieldLabel>
              <Input
                id="lab-slug"
                value={author?.slug ?? ""}
                onChange={(e) => change({ slug: e.target.value, name: author?.name ?? "" })}
              />
            </Field>
          </FieldGroup>
        )}
        <Button onClick={() => setOpen(false)}>Done</Button>
      </PopoverContent>
    </Popover>
  );
}

function canAdvance(
  step: number,
  choice: WizardChoice | undefined,
  loading: boolean,
  model: GlobalModel | undefined,
  rows: ProviderDraft[],
) {
  if (step === 0) return Boolean(choice) && !loading;
  return Boolean(model) && (step === 1 || rows.every(validDraft));
}
