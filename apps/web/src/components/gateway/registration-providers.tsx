import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  Accordion,
  AccordionItem,
  AccordionContent,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { GroupList, Row, RowBlock } from "@/components/harness/group-list";
import { ProviderLogo } from "./provider-logo";
import { validDraft, type ProviderDraft } from "./registration-draft";

/** Permission for one model is distinct from the connection's workspace-wide power switch. */
export function ProviderChoices({
  rows,
  change,
}: {
  rows: ProviderDraft[];
  change: (rows: ProviderDraft[]) => void;
}) {
  if (!rows.length)
    return (
      <FieldDescription>
        No providers configured. Add the model now and connect providers later.
      </FieldDescription>
    );
  return (
    <GroupList
      title="Allow providers for this model"
      description="Turn off a provider to exclude it, even after a sync. You can change this in Details."
    >
      {rows.map((row) => {
        const { provider } = row;
        function update(patch: Partial<ProviderDraft>) {
          change(rows.map((current) => (current === row ? { ...row, ...patch } : current)));
        }
        return (
          <RowBlock key={provider.id}>
            <div className="flex items-center gap-2">
              <ProviderLogo
                slug={provider.catalogue_provider ?? provider.slug}
                className="size-5"
              />
              <div className="mr-auto min-w-0">
                <FieldLabel htmlFor={`allow-${provider.slug}`}>{provider.name}</FieldLabel>
                <p className="text-xs text-muted-foreground">
                  {row.source}
                  {!provider.enabled && " · Disabled for workspace"}
                  {!provider.sync.connected && " · Not connected"}
                  {row.offer.availability && " · Unavailable"}
                </p>
              </div>
              <Switch
                id={`allow-${provider.slug}`}
                checked={row.enabled}
                onCheckedChange={(enabled) => update({ enabled })}
              />
            </div>
            {row.enabled && row.source !== "Existing offer" && (
              <>
                <Accordion
                  type="single"
                  collapsible
                  defaultValue={row.source === "Manual" ? "offer" : undefined}
                >
                  <AccordionItem value="offer">
                    <AccordionTrigger className="items-center gap-2 py-2">
                      <span className="truncate font-mono text-xs">
                        {row.upstreamId || "Set upstream ID"}
                      </span>
                      <span className="shrink-0 text-xs">ID, limits & pricing</span>
                    </AccordionTrigger>
                    <AccordionContent>
                      <OfferFields row={row} change={update} />
                    </AccordionContent>
                  </AccordionItem>
                </Accordion>
                {!validDraft(row) && (
                  <p role="alert" className="text-xs text-destructive">
                    Check the upstream ID, token limits and non-negative prices.
                  </p>
                )}
              </>
            )}
          </RowBlock>
        );
      })}
    </GroupList>
  );
}
function OfferFields({
  row,
  change,
}: {
  row: ProviderDraft;
  change: (patch: Partial<ProviderDraft>) => void;
}) {
  const { provider, offer } = row;
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={`upstream-${provider.slug}`}>Upstream model ID</FieldLabel>
        <Input
          id={`upstream-${provider.slug}`}
          maxLength={256}
          value={row.upstreamId}
          onChange={(e) => change({ upstreamId: e.target.value })}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        {(["context", "max_output"] as const).map((key) => (
          <Field key={key}>
            <FieldLabel htmlFor={`${provider.slug}-${key}`}>
              {key === "context" ? "Context tokens" : "Max output"}
            </FieldLabel>
            <Input
              id={`${provider.slug}-${key}`}
              inputMode="numeric"
              placeholder="Unknown"
              value={offer[key] || ""}
              onChange={(e) =>
                change({ offer: { ...offer, [key]: Number(e.target.value.replace(/\D/g, "")) } })
              }
            />
          </Field>
        ))}
        {(["input", "output"] as const).map((key) => (
          <Field key={key}>
            <FieldLabel htmlFor={`${provider.slug}-${key}`}>
              {key === "input" ? "Input $/M" : "Output $/M"}
            </FieldLabel>
            <Input
              id={`${provider.slug}-${key}`}
              inputMode="decimal"
              maxLength={48}
              placeholder="Unknown"
              value={row[key]}
              onChange={(e) => change({ [key]: e.target.value })}
            />
          </Field>
        ))}
      </div>
      <FieldDescription>
        Prices are USD per million tokens. Leave unknown prices blank. Enter 0 for free.
      </FieldDescription>
    </FieldGroup>
  );
}
export function ReviewProviders({ rows }: { rows: ProviderDraft[] }) {
  const allowed = rows.filter((row) => row.enabled);
  const excluded = rows.filter((row) => !row.enabled);
  return (
    <GroupList title="Provider access">
      {!allowed.length && (
        <RowBlock className="text-sm text-muted-foreground">
          Register only. No provider will serve this model.
        </RowBlock>
      )}
      {allowed.map(({ provider, upstreamId, input, output, offer }) => (
        <Row
          key={provider.id}
          title={provider.name}
          leading={<ProviderLogo slug={provider.slug} className="size-5" />}
          description={
            <span className="block whitespace-normal break-words text-xs">
              <span className="font-mono">{upstreamId}</span>
              <br />
              {input ? `$${input}/M in` : "Input price unknown"} ·{" "}
              {output ? `$${output}/M out` : "Output price unknown"}
              {!provider.enabled && " · Disabled for workspace"}
              {!provider.sync.connected && " · Not connected"}
              {offer.availability && " · Unavailable"}
            </span>
          }
        />
      ))}
      {excluded.length > 0 && (
        <RowBlock className="text-xs text-muted-foreground">
          Disabled for this model: {excluded.map((row) => row.provider.name).join(", ")}
        </RowBlock>
      )}
    </GroupList>
  );
}
