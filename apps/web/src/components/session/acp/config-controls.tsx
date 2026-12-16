import { useMemo, useState } from "react";
import type {
  AcpConfig,
  AcpConfigOption,
  AcpDraftConfig,
  AcpProfile,
} from "contracts/acp/contract";
import { acpModelName, inferModelAuthor, modelKey, nameKey } from "contracts/acp/models";
import { ChevronDownIcon, SlidersHorizontalIcon } from "lucide-react";

import { footerTriggerClassName, ModelPicker } from "../model-picker";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { modelDisplayName, type ModelOption } from "@/components/models/model-options";
import { providerDisplayName } from "@/components/models/provider-names";

const byDisplayName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

type SelectOption = Extract<AcpConfigOption, { type: "select" }>;

/** Overlay choices made before session/new without mutating the agent's defaults. */
export function applyAcpDraft(
  config: AcpConfig | undefined,
  draft: AcpDraftConfig | undefined,
): AcpConfig | undefined {
  if (!config || !draft) return config;
  return {
    ...config,
    options: config.options.map((option) => {
      const value = draft.config.find((entry) => entry.configId === option.id)?.value;
      if (option.type === "boolean" && typeof value === "boolean")
        return { ...option, currentValue: value };
      if (
        option.type === "select" &&
        typeof value === "string" &&
        option.choices.some((choice) => choice.value === value)
      )
        return { ...option, currentValue: value };
      return option;
    }),
    modes:
      config.modes &&
      draft.modeId &&
      config.modes.available.some((mode) => mode.id === draft.modeId)
        ? { ...config.modes, currentModeId: draft.modeId }
        : config.modes,
  };
}

/**
 * The draft config for a Gateway-profile session: the agent's reported option structure (ids,
 * modes, effort) with the model choices replaced by the workspace's Gateway models. The
 * drafted slug travels as a `set_config` command; the Worker maps it onto the agent's live
 * choice value. Without reported defaults (no option id to target) or Gateway models, there
 * is no draft config and the picker keeps its empty fallback.
 */
export function acpGatewayDraftConfig(
  defaults: AcpConfig | undefined,
  models: readonly ModelOption[],
): AcpConfig | undefined {
  if (!defaults || models.length === 0) return undefined;
  const model = defaults.options.find(
    (option) => option.category === "model" && option.type === "select",
  );
  if (!model || model.type !== "select") return undefined;
  return {
    ...defaults,
    options: defaults.options.map((option) =>
      option.id === model.id && option.type === "select"
        ? {
            ...option,
            currentValue: models[0]!.slug,
            choices: models.map((gatewayModel) => ({
              value: gatewayModel.slug,
              name: gatewayModel.name,
            })),
          }
        : option,
    ),
  };
}

/**
 * The `set_config` commands to send after `session/new`. A native session already starts at the
 * agent's reported defaults, so an untouched native draft sends nothing. A Gateway session's
 * picker default is synthetic (the first Gateway model substituted for the agent's native
 * choice), so without an explicit model choice the default still has to be sent for the Worker
 * to map it onto the agent's live choice.
 */
export function acpDraftSubmitConfig(
  defaults: AcpConfig | undefined,
  draft: AcpDraftConfig | undefined,
  profile: AcpProfile,
): AcpDraftConfig["config"] {
  const commands = draft?.config ?? [];
  if (profile !== "gateway") return commands;
  const model = defaults?.options.find(
    (option) => option.category === "model" && option.type === "select",
  );
  if (!model || model.type !== "select") return commands;
  if (commands.some((entry) => entry.configId === model.id)) return commands;
  return [{ configId: model.id, value: model.currentValue }, ...commands];
}

/** One agent choice of a unified model: the provider it routes through and the value to send. */
type ModelVariant = { providerId: string | undefined; value: string };

/**
 * The name most providers use, then the more descriptive one. A `(latest)` note (OpenRouter marks
 * the current version that way) is dropped: the row already is that version.
 */
function commonName(names: string[]) {
  const counts = new Map<string, number>();
  for (const raw of names) {
    const name = raw.replace(/\s*\(latest\)$/i, "");
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]![0];
}

type ModelGroup = { variants: ModelVariant[]; names: string[]; choices: SelectOption["choices"] };

/**
 * Join rows whose IDs differ but whose lab and display name match (an alias ID beside the
 * versioned one), unless they share a provider: one provider's two choices are always two models.
 * The merged row keeps the key of the side with more providers (then the longer key), so it stays
 * the versioned ID that pins refer to.
 */
function mergeAliases(groups: Map<string, ModelGroup>, keyByValue: Map<string, string>) {
  const byName = new Map<string, string>();
  for (const key of [...groups.keys()]) {
    const group = groups.get(key)!;
    const author = group.choices
      .map((choice) => inferModelAuthor(choice.value, choice.name))
      .find((candidate) => candidate !== null);
    if (!author) continue;
    const names = [...new Set(group.names.map((name) => `${author.slug}:${nameKey(name)}`))];
    const targetKey = names.map((name) => byName.get(name)).find((found) => found !== undefined);
    const target = targetKey === undefined ? undefined : groups.get(targetKey);
    const disjoint =
      target &&
      !group.variants.some((variant) =>
        target.variants.some((other) => other.providerId === variant.providerId),
      );
    if (!target || targetKey === undefined || !disjoint) {
      for (const name of names) if (!byName.has(name)) byName.set(name, key);
      continue;
    }
    const keep =
      group.variants.length > target.variants.length ||
      (group.variants.length === target.variants.length && key.length > targetKey.length)
        ? key
        : targetKey;
    const merged: ModelGroup = {
      variants: [...target.variants, ...group.variants],
      names: [...target.names, ...group.names],
      choices: [...target.choices, ...group.choices],
    };
    groups.delete(key);
    groups.delete(targetKey);
    groups.set(keep, merged);
    for (const variant of merged.variants) keyByValue.set(variant.value, keep);
    for (const [name, owner] of byName)
      if (owner === key || owner === targetKey) byName.set(name, keep);
    for (const name of names) if (!byName.has(name)) byName.set(name, keep);
  }
}

/**
 * Project the agent's vocabulary onto the shared Composer picker without Gateway presets. Model
 * choices routed through different providers (`provider/model` values, as OpenCode sends them)
 * become one model with those providers, like Gateway models; `valueFor` maps a model and
 * provider back to the agent's choice.
 */
export function acpModelConfig(config: AcpConfig | undefined) {
  const model = config?.options.find(
    (option): option is SelectOption => option.category === "model" && option.type === "select",
  );
  const reasoning = config?.options.find(
    (option): option is SelectOption =>
      option.category === "thought_level" && option.type === "select",
  );
  const mode = config?.options.find(
    (option): option is SelectOption => option.category === "mode" && option.type === "select",
  );
  const primary = new Set([model?.id, reasoning?.id, mode?.id]);

  const groups = new Map<string, ModelGroup>();
  const keyByValue = new Map<string, string>();
  for (const choice of model?.choices ?? []) {
    const slash = choice.value.indexOf("/");
    const providerId = slash > 0 ? choice.value.slice(0, slash) : choice.group;
    const prefix = slash > 0 ? `${choice.value.slice(0, slash)}/` : "";
    const stripped =
      prefix && choice.name.startsWith(prefix) ? choice.name.slice(prefix.length) : choice.name;
    const name = acpModelName(choice.value, stripped);
    let key = modelKey(choice.value);
    // Two choices of one provider never merge: each keeps its own row under its raw value.
    if (groups.get(key)?.variants.some((variant) => variant.providerId === providerId))
      key = choice.value;
    const group = groups.get(key) ?? { variants: [], names: [], choices: [] };
    group.variants.push({ providerId, value: choice.value });
    group.names.push(name);
    group.choices.push(choice);
    groups.set(key, group);
    keyByValue.set(choice.value, key);
  }
  mergeAliases(groups, keyByValue);

  const models = [...groups]
    .map(([key, group]): ModelOption => {
      const providers = group.variants.flatMap(({ providerId }, index) =>
        providerId
          ? [
              {
                id: providerId,
                name: group.choices[index]!.group ?? providerDisplayName(providerId),
                logo: providerId,
              },
            ]
          : [],
      );
      return {
        slug: key,
        name: commonName(group.names),
        author:
          group.choices
            .map((choice) => inferModelAuthor(choice.value, choice.name))
            .find((author) => author !== null) ?? null,
        providers: providers.length ? providers : undefined,
      };
    })
    // Alphabetical as shown (`Lab: Model`), with version numbers in numeric order.
    .sort((a, b) => byDisplayName.compare(modelDisplayName(a), modelDisplayName(b)));

  const selectedModel = model ? keyByValue.get(model.currentValue) : undefined;
  const selectedProvider = selectedModel
    ? groups.get(selectedModel)?.variants.find((variant) => variant.value === model?.currentValue)
        ?.providerId
    : undefined;

  /** The agent value for a model, through `providerId` when it offers that provider. */
  function valueFor(key: string, providerId: string | undefined) {
    const variants = groups.get(key)?.variants ?? [];
    return (variants.find((variant) => variant.providerId === providerId) ?? variants[0])?.value;
  }

  return {
    model,
    reasoning,
    mode,
    models,
    selectedModel,
    selectedProvider,
    valueFor,
    extra: config?.options.filter((option) => !primary.has(option.id)) ?? [],
  };
}

/**
 * Agent-advertised Model, Reasoning, Mode and extra controls; never uses Gateway presets. Pins are
 * the user's model preferences scoped to `agentId`, since agent model IDs are not Gateway slugs.
 */
export function AcpConfigControls({
  agentId,
  config,
  defaults,
  disabled,
  isOpen,
  onOpenChange,
  onConfigChange,
  onModeChange,
}: {
  agentId: string | undefined;
  config: AcpConfig | undefined;
  /** The agent's starting config; values equal to it are left out of the Composer trigger. */
  defaults?: AcpConfig;
  disabled?: boolean;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onConfigChange: (configId: string, value: string | boolean) => void;
  onModeChange: (modeId: string) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const { model, reasoning, mode, models, selectedModel, selectedProvider, valueFor, extra } =
    useMemo(() => acpModelConfig(config), [config]);
  const starting = useMemo(() => acpModelConfig(defaults), [defaults]);
  // Without reported defaults, a mode literally called `default` is still the agent's default.
  const defaultMode = defaults?.modes?.currentModeId ?? starting.mode?.currentValue ?? "default";
  function selectValue(value: string | undefined) {
    if (model && value && value !== model.currentValue) onConfigChange(model.id, value);
  }
  return (
    <ModelPicker
      variant="agent"
      pinScope={agentId ? `acp:${agentId}:` : undefined}
      models={models}
      isLoading={false}
      selectedModel={selectedModel}
      selectedProvider={selectedProvider}
      reasoningEffort={reasoning?.currentValue}
      reasoningOptions={reasoning?.choices ?? []}
      defaultReasoningEffort={starting.reasoning?.currentValue}
      disabled={disabled}
      agentMode={
        config?.modes
          ? {
              value: config.modes.currentModeId,
              choices: config.modes.available.map((entry) => ({ ...entry, value: entry.id })),
              onChange: onModeChange,
              defaultValue: defaultMode,
            }
          : mode
            ? {
                value: mode.currentValue,
                choices: mode.choices,
                onChange: (value) => onConfigChange(mode.id, value),
                defaultValue: defaultMode,
              }
            : undefined
      }
      agentOptions={
        extra.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="Options" className={footerTriggerClassName}>
                <SlidersHorizontalIcon data-icon="inline-start" />
                Options
                <ChevronDownIcon className="size-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-96 w-72 overflow-y-auto">
              {extra.map((option, index) => (
                <DropdownMenuGroup key={option.id}>
                  {index ? <DropdownMenuSeparator /> : null}
                  {option.type === "boolean" ? (
                    <DropdownMenuCheckboxItem
                      checked={option.currentValue}
                      onCheckedChange={(value) => onConfigChange(option.id, value)}
                    >
                      <OptionLabel name={option.name} description={option.description} />
                    </DropdownMenuCheckboxItem>
                  ) : (
                    <>
                      <DropdownMenuLabel>
                        <OptionLabel name={option.name} description={option.description} />
                      </DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={option.currentValue}
                        onValueChange={(value) => onConfigChange(option.id, value)}
                      >
                        {choiceGroups(option).map(([group, choices]) => (
                          <DropdownMenuGroup key={group}>
                            {group ? <DropdownMenuLabel>{group}</DropdownMenuLabel> : null}
                            {choices.map((choice) => (
                              <DropdownMenuRadioItem key={choice.value} value={choice.value}>
                                <OptionLabel name={choice.name} description={choice.description} />
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuGroup>
                        ))}
                      </DropdownMenuRadioGroup>
                    </>
                  )}
                </DropdownMenuGroup>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : undefined
      }
      isOpen={isOpen ?? localOpen}
      onOpenChange={onOpenChange ?? setLocalOpen}
      onModelChange={(key) => selectValue(valueFor(key, selectedProvider))}
      onProviderChange={(providerId) => {
        if (selectedModel) selectValue(valueFor(selectedModel, providerId));
      }}
      onReasoningEffortChange={(value) => {
        if (reasoning) onConfigChange(reasoning.id, value);
      }}
    />
  );
}

function choiceGroups(option: SelectOption) {
  const groups = new Map<string, SelectOption["choices"]>();
  for (const choice of option.choices) {
    const group = choice.group ?? "";
    const entries = groups.get(group);
    if (entries) entries.push(choice);
    else groups.set(group, [choice]);
  }
  return [...groups];
}

function OptionLabel({ name, description }: { name: string; description?: string }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span>{name}</span>
      {description ? <span className="text-xs text-muted-foreground">{description}</span> : null}
    </span>
  );
}
