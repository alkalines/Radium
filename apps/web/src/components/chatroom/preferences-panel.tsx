import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon } from "lucide-react";
import { toast } from "sonner";

import { GroupList, Row, Tag } from "@/components/harness/group-list";
import { modelDisplayName, type ModelOption } from "@/components/models/model-options";
import { ModelList } from "@/components/models/model-list";
import { WorkspacePageHeader } from "@/components/settings/workspace-page-header";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import type { WorkspaceSettingsUpdate } from "contracts/workspaces/settings";
import { useWorkspace } from "@/components/workspaces/workspace-provider";
import { useSignedIn } from "@/lib/use-signed-in";
import { useTRPC } from "@/lib/use-trpc";

/**
 * Chat defaults of the current workspace (owner-only; the route gates members): the model new
 * chats pre-select, the models that title chats and repair Rich UI, the Chain of Thought timeline,
 * whether replies may use Rich UI, and the system prompt sent with every request. Unset models fall
 * back to the first available model.
 */
export function PreferencesPanel() {
  const { workspaceId } = useWorkspace();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { isAuthenticated, isLoading: sessionLoading } = useSignedIn();
  const workspaceInput = { workspace: workspaceId ?? "" };
  const enabled = isAuthenticated && workspaceId !== undefined;
  const { data: models } = useQuery(
    trpc.gateway.models.available.queryOptions(workspaceInput, { enabled }),
  );
  const { data: decisionsModels } = useQuery(
    trpc.gateway.models.availableDecisions.queryOptions(workspaceInput, { enabled }),
  );
  const { data: workspaceDefaults } = useQuery(
    trpc.workspaces.settings.queryOptions(workspaceInput, { enabled }),
  );
  const defaultModel = workspaceDefaults?.defaultModel;
  const titleModel = workspaceDefaults?.titleModel;
  const titleDecisionsModel = workspaceDefaults?.titleDecisionsModel;
  const openUiRepairModel = workspaceDefaults?.openUiRepairModel;
  const chainOfThoughtEnabled = workspaceDefaults?.enableChainOfThought;
  const systemPrompt = workspaceDefaults?.systemPrompt;
  const responseFormat = workspaceDefaults?.responseFormat;
  const openUiHtmlView = workspaceDefaults?.openUiHtmlView;
  // The server also announces every change on the live feed; refreshing here makes the switch follow at once.
  const refreshSettings = {
    onSuccess: (_data: unknown, { workspace }: { workspace: string }) =>
      queryClient.invalidateQueries(trpc.workspaces.settings.queryFilter({ workspace })),
  };
  const setDefaultModel = useMutation(
    trpc.gateway.models.setDefaultModel.mutationOptions(refreshSettings),
  );
  const setTitleModel = useMutation(
    trpc.gateway.models.setTitleModel.mutationOptions(refreshSettings),
  );
  const setTitleDecisionsModel = useMutation(
    trpc.gateway.models.setTitleDecisionsModel.mutationOptions(refreshSettings),
  );
  const setOpenUiRepairModel = useMutation(
    trpc.gateway.models.setOpenUiRepairModel.mutationOptions(refreshSettings),
  );
  const updateSettings = useMutation(
    trpc.workspaces.updateSettings.mutationOptions(refreshSettings),
  );

  const [open, setOpen] = useState(false);
  const [titleOpen, setTitleOpen] = useState(false);
  const [decisionsTitleOpen, setDecisionsTitleOpen] = useState(false);
  const [repairOpen, setRepairOpen] = useState(false);
  const selected = models?.find((model) => model.slug === defaultModel);
  const selectedTitleModel = models?.find((model) => model.slug === titleModel);
  const selectedDecisionsTitleModel = decisionsModels?.find(
    (model) => model.slug === titleDecisionsModel,
  );
  const selectedRepairModel = models?.find((model) => model.slug === openUiRepairModel);
  const chatModels =
    models?.filter(
      (model) =>
        model.type === "chat" &&
        model.architecture.input_modalities.includes("text") &&
        model.architecture.output_modalities.includes("text"),
    ) ?? [];

  const persist = useCallback(
    async (model: string | null) => {
      if (!isAuthenticated || !workspaceId) return;
      try {
        await setDefaultModel.mutateAsync({ workspace: workspaceId, model });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Failed to update default model.");
      }
    },
    [isAuthenticated, setDefaultModel, workspaceId],
  );

  const persistTitleModel = useCallback(
    async (model: string | null) => {
      if (!isAuthenticated || !workspaceId) return;
      try {
        await setTitleModel.mutateAsync({ workspace: workspaceId, model });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Failed to update title model.");
      }
    },
    [isAuthenticated, setTitleModel, workspaceId],
  );

  const persistTitleDecisionsModel = useCallback(
    async (model: string | null) => {
      if (!isAuthenticated || !workspaceId) return;
      try {
        await setTitleDecisionsModel.mutateAsync({ workspace: workspaceId, model });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Failed to update decisions title model.",
        );
      }
    },
    [isAuthenticated, setTitleDecisionsModel, workspaceId],
  );

  const persistOpenUiRepairModel = useCallback(
    async (model: string | null) => {
      if (!isAuthenticated || !workspaceId) return;
      try {
        await setOpenUiRepairModel.mutateAsync({ workspace: workspaceId, model });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Failed to update Rich UI repair model.",
        );
      }
    },
    [isAuthenticated, setOpenUiRepairModel, workspaceId],
  );

  const persistSettings = useCallback(
    async (update: WorkspaceSettingsUpdate, failure: string) => {
      if (!isAuthenticated || !workspaceId) return;
      try {
        await updateSettings.mutateAsync({ workspace: workspaceId, ...update });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : failure);
      }
    },
    [isAuthenticated, updateSettings, workspaceId],
  );

  const signInRequired = !sessionLoading && !isAuthenticated;
  const modelsLoading = sessionLoading || (enabled && models === undefined);
  const decisionsModelsLoading = sessionLoading || (enabled && decisionsModels === undefined);
  const chainOfThoughtLoading = chainOfThoughtEnabled === undefined;
  const systemPromptLoading = systemPrompt === undefined;
  const responseFormatLoading = responseFormat === undefined;
  const openUiHtmlViewLoading = openUiHtmlView === undefined;

  return (
    <>
      <WorkspacePageHeader
        title="Chat defaults"
        description="How chats run: the models new chats start with, how the conversation is shown, and the system prompt."
      />

      <GroupList title="Model">
        <Row
          title="Default model"
          description="New chats start with it. Unset uses the first available model."
        >
          <ModelPicker
            models={chatModels}
            selectedSlug={defaultModel}
            label={selected ? modelDisplayName(selected) : "Auto (first available)"}
            isLoading={modelsLoading}
            signInRequired={signInRequired}
            disabled={!isAuthenticated}
            open={open}
            onOpenChange={setOpen}
            onSelect={(slug) => void persist(slug)}
            onReset={() => void persist(null)}
          />
        </Row>
        <Row
          title="Title model"
          description="Names new chats from the first message. Unset follows the default model."
        >
          <ModelPicker
            models={models ?? []}
            selectedSlug={titleModel}
            label={
              selectedTitleModel
                ? modelDisplayName(selectedTitleModel)
                : "Auto (default chat model)"
            }
            isLoading={modelsLoading}
            signInRequired={signInRequired}
            disabled={!isAuthenticated}
            open={titleOpen}
            onOpenChange={setTitleOpen}
            onSelect={(slug) => void persistTitleModel(slug)}
            onReset={() => void persistTitleModel(null)}
          />
        </Row>
        <Row
          title="Decisions title model"
          description="Extracts titles as typed fields. Unset uses the LLM title model."
        >
          <ModelPicker
            models={decisionsModels ?? []}
            selectedSlug={titleDecisionsModel}
            label={
              selectedDecisionsTitleModel
                ? modelDisplayName(selectedDecisionsTitleModel)
                : "Auto (LLM titles)"
            }
            isLoading={decisionsModelsLoading}
            signInRequired={signInRequired}
            disabled={!isAuthenticated}
            open={decisionsTitleOpen}
            onOpenChange={setDecisionsTitleOpen}
            onSelect={(slug) => void persistTitleDecisionsModel(slug)}
            onReset={() => void persistTitleDecisionsModel(null)}
          />
        </Row>
        <Row
          title="Rich UI repair model"
          description="Corrects charts, tables, and forms a reply got wrong. Unset follows the default model."
        >
          <ModelPicker
            models={chatModels}
            selectedSlug={openUiRepairModel}
            label={
              selectedRepairModel
                ? modelDisplayName(selectedRepairModel)
                : "Auto (default chat model)"
            }
            isLoading={modelsLoading}
            signInRequired={signInRequired}
            disabled={!isAuthenticated}
            open={repairOpen}
            onOpenChange={setRepairOpen}
            onSelect={(slug) => void persistOpenUiRepairModel(slug)}
            onReset={() => void persistOpenUiRepairModel(null)}
          />
        </Row>
      </GroupList>

      <GroupList title="Conversation">
        <Row
          title="Chain of Thought"
          description="Show reasoning, tool activity, and web search results as one timeline."
        >
          {chainOfThoughtLoading ? (
            <Skeleton className="h-5 w-8 shrink-0" />
          ) : (
            <Switch
              aria-label="Enable Chain of Thought"
              checked={chainOfThoughtEnabled}
              disabled={!isAuthenticated}
              onCheckedChange={(enableChainOfThought) =>
                void persistSettings(
                  { enableChainOfThought },
                  "Failed to update Chain of Thought setting.",
                )
              }
            />
          )}
        </Row>
        <Row
          title="Rich UI"
          description="Let replies include charts, tables, and forms. Each chat can change it from the + menu."
        >
          {responseFormatLoading ? (
            <Skeleton className="h-5 w-8 shrink-0" />
          ) : (
            <Switch
              aria-label="Enable Rich UI"
              checked={responseFormat === "openui"}
              disabled={!isAuthenticated}
              onCheckedChange={(checked) =>
                void persistSettings(
                  { responseFormat: checked ? "openui" : "markdown" },
                  "Failed to update Rich UI setting.",
                )
              }
            />
          )}
        </Row>
        <Row
          title="Interactive HTML views"
          description="Let Rich UI replies run sandboxed HTML and JavaScript for games and animations. Scripts can load from public CDNs."
        >
          {openUiHtmlViewLoading ? (
            <Skeleton className="h-5 w-8 shrink-0" />
          ) : (
            <Switch
              aria-label="Enable interactive HTML views"
              checked={openUiHtmlView}
              disabled={!isAuthenticated || responseFormat === "markdown"}
              onCheckedChange={(checked) =>
                void persistSettings(
                  { openUiHtmlView: checked },
                  "Failed to update interactive HTML views setting.",
                )
              }
            />
          )}
        </Row>
      </GroupList>

      <GroupList title="System prompt">
        <Row
          title="System prompt"
          description="Tell the model it runs in Radium, how Radium is organized, and its rules."
        >
          {systemPromptLoading ? (
            <Skeleton className="h-5 w-8 shrink-0" />
          ) : (
            <Switch
              aria-label="Send the system prompt"
              checked={systemPrompt.enabled}
              disabled={!isAuthenticated}
              onCheckedChange={(enabled) =>
                void persistSettings(
                  { systemPrompt: { ...systemPrompt, enabled } },
                  "Failed to update system prompt setting.",
                )
              }
            />
          )}
        </Row>
        <Row
          title="Model identity"
          description="Include the model's name, author, and slug. Needs the system prompt."
        >
          {systemPromptLoading ? (
            <Skeleton className="h-5 w-8 shrink-0" />
          ) : (
            <Switch
              aria-label="Include the model identity"
              checked={systemPrompt.enabled && systemPrompt.modelIdentity}
              disabled={!isAuthenticated || !systemPrompt.enabled}
              onCheckedChange={(modelIdentity) =>
                void persistSettings(
                  { systemPrompt: { ...systemPrompt, modelIdentity } },
                  "Failed to update system prompt setting.",
                )
              }
            />
          )}
        </Row>
      </GroupList>
    </>
  );
}

/**
 * Trigger plus searchable model list in a popover. Selecting a model closes the popover; `Reset`
 * appears while a model is saved and clears it back to the automatic choice.
 */
function ModelPicker({
  models,
  selectedSlug,
  label,
  isLoading,
  signInRequired,
  disabled,
  open,
  onOpenChange,
  onSelect,
  onReset,
}: {
  models: ModelOption[];
  selectedSlug: string | null | undefined;
  label: string;
  isLoading: boolean;
  signInRequired: boolean;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (slug: string) => void;
  onReset: () => void;
}) {
  if (signInRequired) {
    return <Tag>Sign in required</Tag>;
  }

  if (isLoading) {
    return <Skeleton className="h-8 w-40" />;
  }

  return (
    <div className="flex items-center gap-2">
      {selectedSlug ? (
        <Button variant="ghost" size="sm" onClick={onReset} disabled={disabled}>
          Reset
        </Button>
      ) : null}
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" className="max-w-56" disabled={disabled}>
            <span className="truncate">{label}</span>
            <ChevronDownIcon data-icon="inline-end" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 p-0">
          <ModelList
            models={models}
            selectedSlug={selectedSlug ?? undefined}
            onSelect={(model) => {
              onSelect(model.slug);
              onOpenChange(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}
