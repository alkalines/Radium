import { useRef, useState } from "react";
import * as m from "motion/react-m";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  connectors,
  operations,
  connectorRequest,
  virtualCommand,
  type ConnectorRequest,
  type ConnectorResult,
  type Operation,
} from "contracts/gateway/playground";
import { Tag } from "@/components/harness/group-list";
import type { PlaygroundStartIntent } from "@/components/window/window-tabs";
import {
  GhostIcon,
  AudioLinesIcon,
  BinaryIcon,
  BracesIcon,
  CheckIcon,
  ChevronDownIcon,
  ImageIcon,
  MessageSquareIcon,
  MicIcon,
  PlayIcon,
  ScanTextIcon,
  TerminalIcon,
  SlidersHorizontalIcon,
  VideoIcon,
  WorkflowIcon,
  PlusIcon,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { PlaygroundGeneration as Generation } from "contracts/gateway/playground";
import { transitions } from "@/lib/motion";
import { RadiumWordmark } from "@/components/agentic/radium-wordmark";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import { cn } from "@/lib/utils";
import {
  DecisionsEditor,
  EmbeddingsEditor,
  ExtractionsEditor,
  firstField,
  firstQuestion,
  initialBatch,
  decisionFields,
  embeddingFields,
  extractionFields,
} from "./editors";
import { usePlaygroundHistory } from "./history";
import { Copy, ResponsePane, playgroundEndpoints } from "./response";

/**
 * The expanding pill controls: the New Session entry to the Playground, the way back from it,
 * and the Temporary toggle. Keep the glyph anchored as the label expands on hover or focus;
 * the temporary pill expands toward the screen center. Callers place it: floating over the
 * empty draft, or in the Playground toolbar.
 *
 * Floating over the Session's ambient artwork the pill needs its own outline. In the Playground
 * toolbar it is a quiet ghost chip at the same 28px height as the selectors beside it, so the
 * toolbar reads as one row instead of two bordered discs among flat controls.
 */
export function PlaygroundLauncher({
  onOpen,
  mode = "playground",
  pressed,
  className,
}: {
  onOpen: () => void;
  mode?: "playground" | "session" | "temporary";
  pressed?: boolean;
  className?: string;
}) {
  const { label, Icon } = {
    playground: { label: "Playground", Icon: TerminalIcon },
    session: { label: "Back to session", Icon: MessageSquareIcon },
    temporary: {
      label: pressed ? "Disable temporary mode" : "Enable temporary mode",
      Icon: GhostIcon,
    },
  }[mode];
  const floating = mode === "playground";
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <Button
      asChild
      variant={floating ? "outline" : "ghost"}
      className={cn(
        "gap-0 overflow-hidden rounded-full px-0 transition-colors",
        floating ? "h-9" : "h-7 text-muted-foreground hover:text-foreground",
        !floating && "aria-pressed:bg-accent aria-pressed:text-foreground",
        mode === "temporary" && "flex-row-reverse",
        className,
      )}
    >
      <m.button
        type="button"
        data-mode={mode}
        aria-label={label}
        aria-pressed={pressed}
        title={
          mode === "temporary"
            ? "Temporary runs aren’t saved. Gateway usage and telemetry settings still apply."
            : undefined
        }
        layout
        initial={false}
        transition={transitions.indicator}
        style={{ borderRadius: "999px" }}
        onHoverStart={() => setHovered(true)}
        onHoverEnd={() => setHovered(false)}
        onFocus={(event) => setFocused(event.currentTarget.matches(":focus-visible"))}
        onBlur={() => setFocused(false)}
        onClick={onOpen}
      >
        <m.span
          layout="position"
          transition={transitions.indicator}
          className={cn(
            "grid shrink-0 place-items-center",
            floating ? "size-[calc(2.25rem-2px)]" : "size-7",
          )}
        >
          <Icon aria-hidden="true" className="size-4" />
        </m.span>
        {(hovered || focused) && (
          <m.span
            layout="position"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={transitions.enter}
            className={mode === "temporary" ? "pl-3 text-sm" : "pr-3 text-sm"}
          >
            {label}
          </m.span>
        )}
      </m.button>
    </Button>
  );
}

export function PlaygroundPanel({
  workspace,
  userId,
  generation,
  startIntent,
  onStartIntent,
}: {
  workspace: string;
  userId: string;
  generation?: string;
  startIntent?: PlaygroundStartIntent;
  onStartIntent?: (intent: PlaygroundStartIntent) => void;
}) {
  const navigate = useNavigate();
  const [entry, setEntry] = useState<Generation>();
  const history = usePlaygroundHistory(userId, workspace, !!generation && !entry);
  // A later deletion or retention rollover must not discard edits in an open screen.
  const saved = history.data?.find((item) => item.id === generation);
  if (!entry && saved) setEntry(saved);
  if (generation && !entry) {
    // A deleted or rolled-over generation still needs a way out: this state keeps the way back
    // that the workbench's toolbar normally provides.
    return (
      <div className="relative grid h-full place-items-center">
        <PlaygroundLauncher
          mode="session"
          className="absolute top-2 left-3"
          onOpen={() => void navigate({ to: "/playground", search: {}, replace: true })}
        />
        {history.isError ? (
          <Button variant="outline" onClick={() => history.refetch()}>
            Retry loading generation
          </Button>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {history.isFetching ? "Loading generation…" : "Generation unavailable"}
          </p>
        )}
      </div>
    );
  }
  return (
    <PlaygroundCard
      workspace={workspace}
      initial={entry}
      startIntent={startIntent}
      onStartIntent={onStartIntent}
    />
  );
}

/**
 * The operation and Temporary mode a workbench mounts with. A saved generation being reopened
 * always wins; a fresh workbench instead seeds from the start intent the Tab carried across
 * the generation-clearing remount, falling back to Decisions with Temporary off.
 */
export function playgroundInitialState(
  initial: Generation | undefined,
  intent: { operation: string; temporary: boolean } | undefined,
) {
  if (initial) return { operation: initial.request.operation, temporary: false };
  if (intent && operations.some((operation) => operation === intent.operation))
    return { operation: intent.operation as Operation, temporary: intent.temporary };
  return { operation: "decisions" as Operation, temporary: false };
}

function PlaygroundCard({
  workspace,
  initial,
  startIntent,
  onStartIntent,
}: {
  workspace: string;
  initial?: Generation;
  startIntent?: PlaygroundStartIntent;
  onStartIntent?: (intent: PlaygroundStartIntent) => void;
}) {
  const navigate = useNavigate();
  const api = useTRPC().gateway.playground;
  const client = useTRPCClient().gateway.playground;
  const models = useQuery(
    api.list.queryOptions({ workspace }, { enabled: !!workspace, refetchInterval: 15000 }),
  );
  const seed = playgroundInitialState(initial, startIntent);
  const [operation, pick] = useState<Operation>(seed.operation);
  const [temporary, setTemporary] = useState(seed.temporary);
  const [opened, setOpened] = useState<Generation | undefined>(initial);
  const [draft, setDraft] = useState(0);
  function start(next: Operation) {
    pick(next);
    setOpened(undefined);
    setDraft((id) => id + 1);
    // Drop the URL's generation so the Tab does not re-open the saved run it just left; the URL
    // and the Tab's held generation must agree or returning would resurrect the old payload.
    // Clearing the generation remounts this card (the Window keys it by generation), so carry
    // the pick and Temporary on the Tab first; the remounted card seeds its initializers from it.
    if (initial) {
      onStartIntent?.({ operation: next, temporary });
      void navigate({ to: "/playground", search: {}, replace: true });
    }
  }
  function goBack() {
    // The Playground lives in its own Tab, which stays open in the strip: the way back goes to
    // app Home, never to a popped history entry (a deep link has none, and the Tab is not one).
    void navigate({ to: "/" });
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* One row: the way back and the operation selector lead, the wordmark centers, New
          generation and Temporary trail. The grid keeps the wordmark centered without absolute
          offsets, so neither expanding pill can grow under it; it starts at `lg` because two
          1fr columns must still fit a pill with its label open. Narrower, the wordmark takes
          its own first line and the controls share the second. */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2 lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        <div className="flex min-w-0 items-center gap-1">
          <PlaygroundLauncher mode="session" onOpen={goBack} />
          <CapabilityPicker
            operation={operation}
            pick={(next) => {
              if (next !== operation) start(next);
            }}
          />
        </div>
        <h1
          aria-label="Playground"
          className="order-first flex w-full items-center justify-center gap-2.5 lg:order-none lg:w-auto"
        >
          <RadiumWordmark className="h-6 w-auto" />
          <span className="sr-only">Playground</span>
          <span aria-hidden="true" className="h-4 w-px bg-border" />
          <Tag>Experimental</Tag>
        </h1>
        <div className="ml-auto flex min-w-0 items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => start(operation)}
            title="New generation"
            aria-label="New generation"
          >
            <PlusIcon />
            <span className="hidden sm:inline">New generation</span>
          </Button>
          <PlaygroundLauncher
            mode="temporary"
            pressed={temporary}
            onOpen={() => setTemporary(!temporary)}
          />
        </div>
      </div>
      {models.error && (
        <p role="alert" className="shrink-0 px-4 py-2 text-sm wrap-anywhere text-destructive">
          {models.error.message}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto md:overflow-hidden">
        <Workbench
          key={draft}
          opened={opened}
          operation={operation}
          models={models.data?.find((item) => item.operation === operation)?.models ?? []}
          run={async (request) => {
            let response;
            if (request.operation === "decisions") {
              response = await client.decisions.mutate({
                workspace,
                body: request.body,
                temporary,
              });
            } else if (request.operation === "extractions") {
              response = await client.extractions.mutate({
                workspace,
                body: request.body,
                temporary,
              });
            } else {
              response = await client.embeddings.mutate({
                workspace,
                body: request.body,
                temporary,
              });
            }
            const result = { ...response, body: response.body };
            if (!response.saved && !temporary && result.status >= 200 && result.status < 300)
              toast.error("Generation completed but could not be saved.");
            return result;
          }}
        />
      </div>
    </div>
  );
}

const operationIcons = {
  decisions: WorkflowIcon,
  extractions: ScanTextIcon,
  embeddings: BinaryIcon,
};

/** Operations with no connector yet: shown in the selector, disabled, with their Planned tag. */
export const plannedOperations = [
  { label: "Image", Icon: ImageIcon },
  { label: "Video", Icon: VideoIcon },
  { label: "STT", Icon: MicIcon },
  { label: "TTS", Icon: AudioLinesIcon },
] as const;

type SelectorOption = {
  value: string;
  label: string;
  Icon: LucideIcon;
  disabled?: boolean;
  tag?: string;
};
type SelectorGroup = { label?: string; options: SelectorOption[] };

/**
 * A picker in the Model control's shape: a ghost trigger showing the current choice, opening a
 * popover whose rows carry the check on the active one. Rows are plain buttons, so keyboard
 * use is Tab + Enter and Escape/outside-click close through the Popover.
 */
function Selector({
  label,
  value,
  onPick,
  groups,
  disabled = false,
}: {
  label: string;
  value: string;
  onPick: (value: string) => void;
  groups: SelectorGroup[];
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const current =
    groups.flatMap((group) => group.options).find((option) => option.value === value) ??
    groups[0]?.options[0];
  if (!current) return null;
  const CurrentIcon = current.Icon;
  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={label}
          className="gap-1.5 px-2 text-muted-foreground hover:text-foreground"
        >
          <CurrentIcon />
          <span>{current.label}</span>
          <ChevronDownIcon data-icon="inline-end" className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 gap-0 rounded-2xl p-1">
        <div role="group" aria-label={label} className="grid gap-0.5">
          {groups.map((group, groupIndex) => (
            <div key={group.label ?? groupIndex} className="grid gap-0.5">
              {groupIndex > 0 ? (
                <div aria-hidden="true" className="my-1 h-px bg-border/50" />
              ) : null}
              {group.label ? (
                <p className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground">{group.label}</p>
              ) : null}
              {group.options.map((option) => {
                const Icon = option.Icon;
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={option.disabled}
                    onClick={() => {
                      onPick(option.value);
                      setOpen(false);
                    }}
                    className="flex min-h-7 w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-sm outline-hidden hover:bg-accent focus-visible:bg-accent focus-visible:ring-3 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0"
                  >
                    <Icon className="size-4" />
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {option.tag ? <Tag>{option.tag}</Tag> : null}
                    {option.value === value ? <CheckIcon className="size-4" /> : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function CapabilityPicker({
  operation,
  pick,
}: {
  operation: Operation;
  pick: (operation: Operation) => void;
}) {
  return (
    <Selector
      label="Operation"
      value={operation}
      onPick={(value) => pick(value as Operation)}
      groups={[
        {
          options: operations.map((id) => ({
            value: id,
            label: connectors[id].label,
            Icon: operationIcons[id],
          })),
        },
        {
          label: "Planned",
          options: plannedOperations.map(({ label, Icon }) => ({
            value: label,
            label,
            Icon,
            disabled: true,
            tag: "Planned",
          })),
        },
      ]}
    />
  );
}

/** Recreate the current request against the public HTTP surface with curl. */
export function curlCommand(request: ConnectorRequest) {
  const json = JSON.stringify(request.body).replaceAll("'", "'\\''");
  return [
    `curl ${playgroundEndpoints[request.operation]} \\`,
    `  -H "Authorization: Bearer $RADIUM_API_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${json}'`,
  ].join("\n");
}

export function parseDraft(
  operation: Operation,
  raw: string | undefined,
  fields: () => unknown,
  models: string[],
) {
  try {
    const body: unknown = raw === undefined ? fields() : JSON.parse(raw);
    const parsed = connectorRequest.safeParse({ operation, body });
    const json = JSON.stringify(body, null, 2);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { json, error: `${issue.path.slice(1).join(".")}: ${issue.message}` };
    }
    if (!models.includes(parsed.data.body.model))
      return { json, error: "Model is not available for this operation." };
    return { json, request: parsed.data };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Invalid request." };
  }
}

export function Workbench({
  opened,
  operation,
  models,
  run,
}: {
  opened?: Generation;
  operation: Operation;
  models: string[];
  run: (request: ConnectorRequest) => Promise<ConnectorResult>;
}) {
  const [model, setModel] = useState("");
  const [state, setState] = useState("");
  const [rows, setRows] = useState([firstQuestion]);
  const [fieldRows, setFieldRows] = useState([firstField]);
  const [batch, update] = useState(initialBatch);
  const [raw, setRaw] = useState<string | undefined>(
    () => opened && JSON.stringify(opened.request.body, null, 2),
  );
  const [result, setResult] = useState<ConnectorResult | undefined>(opened?.result);
  const [ranRequest, setRanRequest] = useState<ConnectorRequest | undefined>(opened?.request);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const gutter = useRef<HTMLPreElement>(null);
  const draft = parseDraft(
    operation,
    raw,
    () => {
      if (operation === "decisions") return { model, ...decisionFields(state, rows) };
      if (operation === "extractions") return { model, ...extractionFields(state, fieldRows) };
      return { model, ...embeddingFields(batch) };
    },
    models,
  );
  async function send() {
    if (!draft.request || pending) return;
    // Snapshot the request that produced the result: extraction highlights and summaries must
    // keep describing this payload, not whatever the draft is edited into afterwards.
    const snapshot = draft.request;
    setRanRequest(snapshot);
    setPending(true);
    setResult(undefined);
    setError(undefined);
    try {
      setResult(await run(snapshot));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed.");
    } finally {
      setPending(false);
    }
  }
  let editor;
  if (operation === "decisions") {
    editor = <DecisionsEditor {...{ state, setState, rows, setRows }} />;
  } else if (operation === "extractions") {
    editor = <ExtractionsEditor {...{ state, setState, rows: fieldRows, setRows: setFieldRows }} />;
  } else {
    editor = <EmbeddingsEditor batch={batch} update={update} />;
  }
  return (
    <div className="grid min-w-0 md:h-full md:grid-cols-2">
      <section
        className="min-w-0 md:min-h-0 md:overflow-y-auto"
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            !(event.metaKey || event.ctrlKey) ||
            event.nativeEvent.isComposing
          )
            return;
          event.preventDefault();
          if (!event.repeat) void send();
        }}
      >
        <WorkbenchHeader
          raw={raw !== undefined}
          canEditJson={raw !== undefined || !!draft.json}
          onToggleRaw={() => setRaw(raw === undefined ? draft.json : undefined)}
          command={draft.request && virtualCommand(draft.request)}
          canRun={!!draft.request && !pending}
          rerun={!!opened}
          onRun={() => void send()}
        />
        <div className="grid min-w-0 gap-4 px-4 pt-1 pb-4 text-sm">
          {raw === undefined ? (
            <>
              <label className="flex items-center gap-4">
                <span className="font-medium">Model</span>
                <select
                  aria-label="Model"
                  className="h-8 min-w-0 flex-1 rounded-md border bg-background/60 px-2 font-mono text-[13px]"
                  value={models.includes(model) ? model : ""}
                  onChange={(e) => setModel(e.target.value)}
                >
                  <option value="" disabled>
                    {models.length ? "Select model" : "No routable models"}
                  </option>
                  {models.map((slug) => (
                    <option key={slug}>{slug}</option>
                  ))}
                </select>
              </label>
              {editor}
            </>
          ) : (
            <div className="relative -mx-4 -mt-1 -mb-4 flex overflow-hidden bg-background/40 pl-12">
              <pre
                ref={gutter}
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 w-12 overflow-hidden border-r py-3 pr-3 text-right font-mono text-xs leading-5 text-subtle-foreground select-none"
              >
                {raw
                  .split("\n")
                  .map((_, index) => index + 1)
                  .join("\n")}
              </pre>
              <Textarea
                className="field-sizing-fixed h-96 min-w-0 resize-y rounded-none border-0 bg-transparent py-3 pl-4 font-mono text-xs leading-5 md:text-xs"
                aria-label="Request JSON"
                wrap="off"
                onScroll={(event) => {
                  if (gutter.current) gutter.current.scrollTop = event.currentTarget.scrollTop;
                }}
                spellCheck={false}
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
            </div>
          )}
          {draft.error && (model || raw !== undefined || !draft.json) && (
            <span role="alert" className="wrap-anywhere text-destructive">
              {draft.error}
            </span>
          )}
        </div>
        <div className="sticky bottom-0 flex justify-end border-t bg-background px-4 py-2">
          <Copy label="Copy curl command" text={draft.request && curlCommand(draft.request)} />
        </div>
      </section>
      <ResponsePane
        key={pending ? "pending" : "ready"}
        {...{ operation, result, error, pending }}
        request={ranRequest}
      />
    </div>
  );
}

/** The editor pane's title row: Parameters/JSON selector, copyable command, and Run. */
function WorkbenchHeader({
  raw,
  canEditJson,
  onToggleRaw,
  command,
  canRun,
  rerun,
  onRun,
}: {
  raw: boolean;
  canEditJson: boolean;
  onToggleRaw: () => void;
  command?: string;
  canRun: boolean;
  rerun: boolean;
  onRun: () => void;
}) {
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
  return (
    <div className="flex h-11 items-center justify-between px-4">
      <Selector
        label="Editor"
        value={raw ? "json" : "parameters"}
        disabled={!canEditJson}
        onPick={(value) => {
          if ((value === "json") !== raw) onToggleRaw();
        }}
        groups={[
          {
            options: [
              { value: "parameters", label: "Parameters", Icon: SlidersHorizontalIcon },
              { value: "json", label: "JSON", Icon: BracesIcon },
            ],
          },
        ]}
      />
      <div className="flex items-center gap-1">
        <Copy label="Copy command" text={command} iconOnly />
        <Button
          className="rounded-md"
          size="sm"
          disabled={!canRun}
          onClick={onRun}
          aria-keyshortcuts="Control+Enter Meta+Enter"
        >
          <PlayIcon />
          {rerun ? "Run again" : "Run"}
          <Kbd className="ml-1 hidden font-mono sm:inline-flex">{isMac ? "⌘↵" : "Ctrl ↵"}</Kbd>
        </Button>
      </div>
    </div>
  );
}
