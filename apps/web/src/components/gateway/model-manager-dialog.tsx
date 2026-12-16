import { useState, type Dispatch, type SetStateAction } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowLeftIcon } from "lucide-react";
import { toast } from "sonner";
import type { GlobalModel } from "contracts/gateway/models";
import type { ProviderModel } from "contracts/gateway/provider";
import { Button } from "@/components/ui/button";
import { DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import type { RouterOutputs } from "@/lib/trpc";
import { useTRPC } from "@/lib/use-trpc";
import { useGatewayRefresh } from "./use-gateway-refresh";

export type WorkspaceProviderView = RouterOutputs["gateway"]["providers"]["list"][number];

/** Shift a decimal price without rounding while converting per-token and per-million rates. */
export function shiftPrice(value: string, places: number): string {
  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(
    value.startsWith(".") ? `0${value}` : value,
  );
  if (!match) return "";
  const digits = match[1] + (match[2] ?? "");
  const point = match[1].length + Number(match[3] ?? 0) + places;
  let result: string;
  if (point <= 0) result = `0.${"0".repeat(-point)}${digits}`;
  else if (point >= digits.length) result = digits + "0".repeat(point - digits.length);
  else result = `${digits.slice(0, point)}.${digits.slice(point)}`;
  const [whole, fraction] = result.split(".");
  const normalizedWhole = whole.replace(/^0+(?=\d)/, "");
  const normalizedFraction = fraction?.replace(/0+$/, "");
  return normalizedFraction ? `${normalizedWhole}.${normalizedFraction}` : normalizedWhole;
}

function perTokenString(dollarsPerMillion: string): string {
  return shiftPrice(dollarsPerMillion, -6);
}

type TierRate = {
  id: string;
  enabled: boolean;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  cacheWrite1h: string;
  source?: string;
  thresholds?: WorkspaceProviderView["models"][number]["pricing"]["tiers"];
};

export function initialTierRates(
  tiers: WorkspaceProviderView["models"][number]["service_tiers"] = [],
  base?: WorkspaceProviderView["models"][number]["pricing"],
): TierRate[] {
  const ids = [
    ...new Set(["default", "flex", "priority", "ultrafast", ...tiers.map((tier) => tier.id)]),
  ];
  const perMillion = (rate: string | undefined) =>
    rate === undefined || rate === "" ? "" : shiftPrice(rate, 6);
  return ids.map((id) => {
    const tier = tiers.find((entry) => entry.id === id);
    const pricing = tier?.pricing ?? (id === "default" ? base : undefined);
    return {
      id,
      enabled: id === "default" || tier !== undefined,
      source: tier?.source,
      thresholds: pricing?.tiers,
      input: perMillion(pricing?.input),
      output: perMillion(pricing?.output),
      cacheRead: perMillion(pricing?.cache_read),
      cacheWrite: perMillion(pricing?.cache_write),
      cacheWrite1h: perMillion(pricing?.cache_write_1h),
    };
  });
}

function validTierRates(tiers: TierRate[]) {
  return tiers.every((tier) => {
    if (!tier.enabled) return true;
    const rates = [tier.input, tier.output, tier.cacheRead, tier.cacheWrite, tier.cacheWrite1h];
    if (rates.every((rate) => !rate)) return true;
    return (
      Boolean(tier.input && tier.output) &&
      rates.every((rate) => !rate || (Number.isFinite(Number(rate)) && Number(rate) >= 0))
    );
  });
}

export function tierPricing(tiers: TierRate[]) {
  return tiers
    .filter((tier) => tier.enabled)
    .map((tier) => ({
      id: tier.id,
      ...(tier.source ? { source: tier.source } : {}),
      ...(tier.input && tier.output
        ? {
            pricing: {
              input: perTokenString(tier.input),
              output: perTokenString(tier.output),
              ...(tier.cacheRead ? { cache_read: perTokenString(tier.cacheRead) } : {}),
              ...(tier.cacheWrite ? { cache_write: perTokenString(tier.cacheWrite) } : {}),
              ...(tier.cacheWrite1h ? { cache_write_1h: perTokenString(tier.cacheWrite1h) } : {}),
              ...(tier.thresholds ? { tiers: tier.thresholds } : {}),
            },
          }
        : {}),
    }));
}

function TierRateFields({
  tierRates,
  setTierRates,
}: {
  tierRates: TierRate[];
  setTierRates: Dispatch<SetStateAction<TierRate[]>>;
}) {
  const labels = {
    input: "Input",
    output: "Output",
    cacheRead: "Cache read",
    cacheWrite: "Cache write (5m)",
    cacheWrite1h: "Cache write (1h)",
  };
  return (
    <Field>
      <FieldLabel>Service tiers</FieldLabel>
      <FieldDescription>
        Enable supported tiers. Leave all rates blank when unknown; otherwise input and output rates
        are required. Rates are dollars per million tokens.
      </FieldDescription>
      {tierRates.map((tier, index) => (
        <div key={tier.id} className="flex flex-col gap-2 border-t py-2">
          <Field orientation="horizontal">
            <FieldLabel htmlFor={`cm-tier-${tier.id}`} className="font-normal">
              {tier.id}
            </FieldLabel>
            <Switch
              id={`cm-tier-${tier.id}`}
              checked={tier.enabled}
              disabled={tier.id === "default"}
              onCheckedChange={(enabled) =>
                setTierRates((current) =>
                  current.map((item, i) => (i === index ? { ...item, enabled } : item)),
                )
              }
            />
          </Field>
          {tier.enabled && (
            <div className="grid grid-cols-2 gap-2">
              {(["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] as const).map(
                (field) => (
                  <Field key={field}>
                    <FieldLabel htmlFor={`cm-tier-${tier.id}-${field}`}>
                      {labels[field]} $/M
                    </FieldLabel>
                    <Input
                      id={`cm-tier-${tier.id}-${field}`}
                      inputMode="decimal"
                      value={tier[field]}
                      onChange={(event) => {
                        const value = event.target.value.replace(/[^0-9.]/g, "");
                        setTierRates((current) =>
                          current.map((item, i) =>
                            i === index ? { ...item, [field]: value } : item,
                          ),
                        );
                      }}
                    />
                  </Field>
                ),
              )}
            </div>
          )}
        </div>
      ))}
    </Field>
  );
}

export function EditModelTiers({
  provider,
  modelId,
  workspaceId,
  onBack,
}: {
  provider: WorkspaceProviderView;
  modelId: string;
  workspaceId: string | undefined;
  onBack: () => void;
}) {
  const trpc = useTRPC();
  const update = useMutation(
    trpc.gateway.providers.setModelServiceTiers.mutationOptions(useGatewayRefresh()),
  );
  const model = provider.models.find((entry) => entry.model === modelId);
  const [tierRates, setTierRates] = useState(() =>
    initialTierRates(model?.service_tiers, model?.pricing),
  );
  const [submitting, setSubmitting] = useState(false);

  async function save() {
    if (!workspaceId || !model || !validTierRates(tierRates)) return;
    setSubmitting(true);
    try {
      await update.mutateAsync({
        workspace: workspaceId,
        slug: provider.slug,
        model: modelId,
        serviceTiers: tierPricing(tierRates),
      });
      toast.success("Service tiers updated.");
      onBack();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update service tiers.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <DialogHeader className="p-6 pb-4">
        <DialogTitle>Service tiers</DialogTitle>
        <DialogDescription className="font-mono text-xs">{modelId}</DialogDescription>
      </DialogHeader>
      <div className="max-h-[58svh] overflow-y-auto border-y px-6 py-4">
        <TierRateFields tierRates={tierRates} setTierRates={setTierRates} />
      </div>
      <DialogFooter className="p-4">
        <Button variant="outline" onClick={onBack} disabled={submitting}>
          Back
        </Button>
        <Button onClick={save} disabled={submitting || !model || !validTierRates(tierRates)}>
          {submitting && <Spinner data-icon="inline-start" />} Save
        </Button>
      </DialogFooter>
    </>
  );
}

export function OfferEditor({
  registered,
  provider,
  workspaceId,
  onBack,
}: {
  registered: GlobalModel;
  provider: WorkspaceProviderView;
  workspaceId: string;
  onBack: () => void;
}) {
  const trpc = useTRPC();
  const addModels = useMutation(
    trpc.gateway.providers.addModels.mutationOptions(useGatewayRefresh()),
  );
  const { slug, name, reasoning } = registered;
  const existing = provider.models.find((m) => m.model === slug);
  const [initial] = useState(() => offerDefaults(existing, slug));
  const [autoManaged, setAutoManaged] = useState(
    !provider.sync.suppressedIds.includes(initial.upstreamId),
  );
  const [upstreamId, setUpstreamId] = useState(initial.upstreamId);
  const [context, setContext] = useState(initial.context);
  const [maxOutput, setMaxOutput] = useState(initial.maxOutput);
  const [tierRates, setTierRates] = useState(initial.tierRates);

  const [tools, setTools] = useState(initial.tools);
  const [submitting, setSubmitting] = useState(false);

  const valid = name.trim() && upstreamId.trim() && validTierRates(tierRates);
  async function submit() {
    if (!valid || !workspaceId) return;
    setSubmitting(true);
    try {
      const supported_parameters: ProviderModel["supported_parameters"] = [
        "max_tokens",
        "stop",
        "seed",
        "temperature",
        "top_p",
        "frequency_penalty",
        "presence_penalty",
      ];
      if (tools) supported_parameters.push("tools", "tool_choice", "parallel_tool_calls");
      if (reasoning) supported_parameters.push("reasoning");

      const tiers = tierPricing(tierRates);
      await addModels.mutateAsync({
        workspace: workspaceId,
        slug: provider.slug,
        autoManaged: provider.sync.supported ? autoManaged : undefined,
        models: [
          {
            global: registered,
            provider: {
              ...existing,
              availability:
                autoManaged && upstreamId.trim() === initial.upstreamId
                  ? existing?.availability
                  : undefined,
              model: slug,
              upstream_model_id: upstreamId.trim(),
              context: Number(context) || 0,
              max_output: Number(maxOutput) || 0,
              pricing: tiers[0]?.pricing ?? { input: "", output: "" },
              service_tiers: tiers,
              supported_parameters: existing?.supported_parameters ?? supported_parameters,
              moderated: existing?.moderated ?? false,
            },
          },
        ],
      });
      toast.success(`Saved ${name.trim()}.`);
      onBack();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to add model.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <DialogHeader className="p-6 pb-4">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" onClick={onBack} aria-label="Back">
            <ArrowLeftIcon />
          </Button>
          <div className="flex flex-col">
            <DialogTitle>{existing ? "Edit offer" : "Add offer"}</DialogTitle>
            <DialogDescription>
              {name} · {provider.name}
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div className="max-h-[58svh] overflow-y-auto border-y px-6 py-4">
        <FieldGroup>
          {provider.sync.supported && (
            <AvailabilityField
              providerName={provider.name}
              checked={autoManaged}
              change={setAutoManaged}
            />
          )}
          <Field>
            <FieldLabel htmlFor="cm-upstream">Upstream model id</FieldLabel>
            <Input
              id="cm-upstream"
              placeholder="gpt-4o-mini"
              value={upstreamId}
              onChange={(event) => setUpstreamId(event.target.value)}
            />
            <FieldDescription>The id sent to the provider’s API.</FieldDescription>
          </Field>

          <div className="grid grid-cols-2 gap-4">
            <Field>
              <FieldLabel htmlFor="cm-context">Context tokens</FieldLabel>
              <Input
                id="cm-context"
                inputMode="numeric"
                placeholder="128000"
                value={context}
                onChange={(event) => setContext(event.target.value.replace(/[^0-9]/g, ""))}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="cm-output">Max output</FieldLabel>
              <Input
                id="cm-output"
                inputMode="numeric"
                placeholder="16384"
                value={maxOutput}
                onChange={(event) => setMaxOutput(event.target.value.replace(/[^0-9]/g, ""))}
              />
            </Field>
          </div>

          <TierRateFields tierRates={tierRates} setTierRates={setTierRates} />

          {!existing && (
            <Field orientation="horizontal">
              <FieldLabel htmlFor="cm-tools">Supports tool calling</FieldLabel>
              <Switch id="cm-tools" checked={tools} onCheckedChange={setTools} />
            </Field>
          )}
        </FieldGroup>
      </div>

      <DialogFooter className="p-4">
        <Button variant="outline" onClick={onBack} disabled={submitting}>
          Back
        </Button>
        <Button onClick={submit} disabled={submitting || !valid}>
          {submitting && <Spinner data-icon="inline-start" />}
          Save offer
        </Button>
      </DialogFooter>
    </>
  );
}

/** Preserve the effective upstream id and exact tier rates when opening an existing offer. */
function offerDefaults(
  existing: WorkspaceProviderView["models"][number] | undefined,
  slug: string,
) {
  return {
    upstreamId: existing?.upstream_model_id ?? slug,
    context: String(existing?.context ?? ""),
    maxOutput: String(existing?.max_output ?? ""),
    tierRates: initialTierRates(existing?.service_tiers, existing?.pricing),
    tools: existing?.supported_parameters.includes("tools") ?? false,
  };
}

export function AvailabilityField({
  providerName,
  checked,
  change,
}: {
  providerName: string;
  checked: boolean;
  change: (checked: boolean) => void;
}) {
  return (
    <Field>
      <div className="flex items-center justify-between gap-3">
        <FieldLabel htmlFor="sync-availability">Sync model availability</FieldLabel>
        <Switch
          id="sync-availability"
          aria-describedby="sync-availability-help"
          checked={checked}
          onCheckedChange={change}
        />
      </div>
      <FieldDescription id="sync-availability-help">
        {checked
          ? `Only route requests through ${providerName} while its listing includes this model. Sync restores the offer if the model returns.`
          : `Keep this offer available even when ${providerName} doesn’t list the model. You can remove the offer manually.`}
      </FieldDescription>
    </Field>
  );
}
