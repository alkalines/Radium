import type { GlobalModel } from "contracts/gateway/models";
import { serviceTiersForModel, type ProviderModel } from "contracts/gateway/provider";
import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { ModelAuthorLogo, ProviderLogos } from "@/components/models/model-list";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import type { WorkspaceProviderView } from "./model-manager-dialog";
import type { ModelProviderOption } from "@/components/models/model-options";
import { formatPerMillion, formatTokens } from "./models-dev-catalogue";

type Terms = { logos: ModelProviderOption[]; active: ProviderModel[]; saved: ProviderModel[] };

function offerSummary(offers: ProviderModel[]) {
  const contexts = offers.map((offer) => offer.context).filter((n) => n > 0);
  let context = "—";
  if (contexts.length) {
    const min = formatTokens(Math.min(...contexts));
    const max = formatTokens(Math.max(...contexts));
    context = min === max ? min : `${min}–${max}`;
  }
  const first = offers[0];
  const standard = first && (serviceTiersForModel(first)[0].pricing ?? first.pricing);
  const input = standard?.input ? formatPerMillion(standard.input) : "—";
  const output = standard?.output ? formatPerMillion(standard.output) : "—";
  return `In ${input} · Out ${output} · ${context} context`;
}

function indexOffers(providers: WorkspaceProviderView[]) {
  const terms = new Map<string, Terms>();
  for (const provider of providers) {
    const disabled = new Set(provider.disabled_models);
    const seen = new Set<string>();
    for (const offer of provider.models) {
      const row: Terms = terms.get(offer.model) ?? { logos: [], active: [], saved: [] };
      row.saved.push(offer);
      if (
        provider.enabled &&
        provider.sync.connected &&
        !disabled.has(offer.model) &&
        !offer.availability
      )
        row.active.push(offer);
      if (seen.has(offer.model)) continue;
      seen.add(offer.model);
      row.logos.push({
        id: provider.slug,
        name: provider.name,
        logo: provider.catalogue_provider ?? provider.slug,
      });
      terms.set(offer.model, row);
    }
  }
  return terms;
}

type GroupProps = {
  models: (GlobalModel & { registered: boolean })[];
  providers: WorkspaceProviderView[];
  filtered: boolean;
  search: string;
  details: (model: GlobalModel) => void;
};
export function ModelGroups({ models, providers, filtered, search, details }: GroupProps) {
  const query = search.trim().toLowerCase();
  const terms = indexOffers(providers);
  const visible: GlobalModel[] = [];
  const unassigned: GlobalModel[] = [];
  for (const model of models) {
    if (!`${model.name} ${model.slug} ${model.author.name}`.toLowerCase().includes(query)) continue;
    if (filtered && !terms.has(model.slug)) {
      if (model.registered) unassigned.push(model);
    } else visible.push(model);
  }
  function renderModel(model: GlobalModel) {
    const row = terms.get(model.slug);
    const active = Boolean(row?.active.length);
    const summary = offerSummary(row?.active.length ? row.active : (row?.saved ?? []));
    return (
      <Row
        key={model.slug}
        leading={<ModelAuthorLogo author={model.author} />}
        title={
          <span
            title={`${model.author.name}: ${model.name}`}
            className={active ? undefined : "text-muted-foreground line-through"}
          >
            {!active && <span className="sr-only">Unavailable: </span>}
            <span className="text-muted-foreground">{model.author.name}: </span>
            {model.name}
          </span>
        }
        description={
          <span className="whitespace-normal text-xs tabular-nums" title={summary}>
            {summary}
          </span>
        }
      >
        {row && <ProviderLogos providers={row.logos} />}
        <Button variant="ghost" size="sm" onClick={() => details(model)}>
          Details
        </Button>
      </Row>
    );
  }
  return (
    <>
      <GroupList title="Available Models">
        {visible.map(renderModel)}
        {!visible.length && (
          <RowBlock className="text-sm text-muted-foreground">
            {query ? "No models match your search." : "No models added yet."}
          </RowBlock>
        )}
      </GroupList>
      {unassigned.length > 0 && (
        <Accordion type="single" collapsible>
          <AccordionItem value="unassigned">
            <AccordionTrigger>Add a registered model ({unassigned.length})</AccordionTrigger>
            <AccordionContent>
              <ul>{unassigned.map(renderModel)}</ul>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      )}
    </>
  );
}
