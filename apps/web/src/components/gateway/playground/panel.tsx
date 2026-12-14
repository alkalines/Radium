import { useRef, useState } from "react";
import * as m from "motion/react-m";
import { useQuery } from "@tanstack/react-query";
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
import {
  MessageSquareIcon,
  GhostIcon,
  BinaryIcon,
  BracesIcon,
  PlayIcon,
  TerminalIcon,
  SlidersHorizontalIcon,
  WorkflowIcon,
  PlusIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { PlaygroundGeneration as Generation } from "contracts/gateway/playground";
import { transitions } from "@/lib/motion";
import { RadiumWordmark } from "@/components/agentic/radium-wordmark";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { useTRPC, useTRPCClient } from "@/lib/use-trpc";
import {
  DecisionsEditor,
  EmbeddingsEditor,
  firstQuestion,
  initialBatch,
  decisionFields,
  embeddingFields,
} from "./editors";
import { usePlaygroundHistory } from "./history";
import { Copy, ResponsePane } from "./response";

/** Keep the glyph anchored as the label expands towards the draft. */
export function PlaygroundLauncher({
  onOpen,
  mode = "playground",
  pressed,
}: {
  onOpen: () => void;
  mode?: "playground" | "session" | "temporary";
  pressed?: boolean;
}) {
  const { label, Icon } = {
    playground: { label: "Playground", Icon: TerminalIcon },
    session: { label: "Back to session", Icon: MessageSquareIcon },
    temporary: {
      label: pressed ? "Disable temporary mode" : "Enable temporary mode",
      Icon: GhostIcon,
    },
  }[mode];
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <Button
      asChild
      variant={pressed ? "default" : "outline"}
      className="absolute top-3 left-3 z-10 h-9 gap-0 overflow-hidden rounded-full px-0 transition-colors data-[mode=temporary]:right-3 data-[mode=temporary]:left-auto data-[mode=temporary]:flex-row-reverse"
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
          className="grid size-[calc(2.25rem-2px)] shrink-0 place-items-center"
        >
          <Icon aria-hidden="true" className="size-4" />
        </m.span>
        {(hovered || focused) && (
          <m.span
            layout="position"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={transitions.enter}
            className={mode === "temporary" ? "pl-3.5 text-sm" : "pr-3.5 text-sm"}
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
  onBack,
}: {
  workspace: string;
  userId: string;
  generation?: string;
  onBack: () => void;
}) {
  const [entry, setEntry] = useState<Generation>();
  const history = usePlaygroundHistory(userId, workspace, !!generation && !entry);
  // A later deletion or retention rollover must not discard edits in an open Tab.
  const saved = history.data?.find((item) => item.id === generation);
  if (!entry && saved) setEntry(saved);
  if (generation && !entry) {
    return (
      <div className="relative grid h-full place-items-center">
        <PlaygroundLauncher mode="session" onOpen={onBack} />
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
  return <PlaygroundCard workspace={workspace} initial={entry} onBack={onBack} />;
}

function PlaygroundCard({
  workspace,
  initial,
  onBack,
}: {
  workspace: string;
  initial?: Generation;
  onBack: () => void;
}) {
  const api = useTRPC().gateway.playground;
  const client = useTRPCClient().gateway.playground;
  const models = useQuery(
    api.list.queryOptions({ workspace }, { enabled: !!workspace, refetchInterval: 15000 }),
  );
  const [operation, pick] = useState<Operation>(initial?.request.operation ?? "decisions");
  const [temporary, setTemporary] = useState(false);
  const [opened, setOpened] = useState<Generation | undefined>(initial);
  const [draft, setDraft] = useState(0);
  function start(next: Operation) {
    pick(next);
    setOpened(undefined);
    setDraft((id) => id + 1);
  }
  return (
    <div className="relative h-full">
      <PlaygroundLauncher mode="session" onOpen={onBack} />
      <PlaygroundLauncher
        mode="temporary"
        pressed={temporary}
        onOpen={() => setTemporary(!temporary)}
      />
      <div className="flex h-full flex-col overflow-y-auto">
        <div className="relative mx-auto my-auto w-full max-w-5xl shrink-0 px-3 py-16 sm:px-6">
          <h1
            aria-label="Radium Playground"
            className="mb-6 flex items-center justify-center gap-3 pt-2 text-base font-medium md:gap-5"
          >
            <RadiumWordmark className="h-6 w-auto md:h-9" />
            <span className="border-l border-foreground/25 pl-3 tracking-tight md:pl-5">
              Playground
            </span>
          </h1>
          <div className="overflow-hidden rounded-2xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b p-2">
              <CapabilityPicker
                operation={operation}
                pick={(next) => {
                  if (next !== operation) start(next);
                }}
              />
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
            </div>
            {models.error && (
              <p role="alert" className="px-4 py-2 text-sm wrap-anywhere text-destructive">
                {models.error.message}
              </p>
            )}
            <Workbench
              key={draft}
              opened={opened}
              operation={operation}
              models={models.data?.find((item) => item.operation === operation)?.models ?? []}
              run={async (request) => {
                const response =
                  request.operation === "decisions"
                    ? await client.decisions.mutate({ workspace, body: request.body, temporary })
                    : await client.embeddings.mutate({
                        workspace,
                        body: request.body,
                        temporary,
                      });
                const result = { ...response, body: response.body };
                if (!response.saved && !temporary && result.status >= 200 && result.status < 300)
                  toast.error("Generation completed but could not be saved.");
                return result;
              }}
            />
          </div>
        </div>
      </div>
    </div>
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
    <div className="relative flex items-center gap-1">
      {operations.map((id) => (
        <Button
          key={id}
          size="sm"
          variant="ghost"
          className="px-2 text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
          aria-pressed={operation === id}
          onClick={() => pick(id)}
        >
          {id === "decisions" ? (
            <WorkflowIcon className="hidden sm:block" />
          ) : (
            <BinaryIcon className="hidden sm:block" />
          )}
          {connectors[id].label}
        </Button>
      ))}
      <details>
        <summary
          className="cursor-pointer list-none px-1 py-1 text-xs text-muted-foreground hover:text-foreground"
          title="Planned operations"
        >
          <span className="hidden sm:inline">Planned</span>
          <span className="sm:hidden" aria-label="Planned operations">
            •••
          </span>
        </summary>
        <div className="absolute right-0 z-10 mt-1 grid rounded-xl border bg-popover p-1">
          {["Image", "Video", "STT", "TTS"].map((label) => (
            <Button
              key={label}
              className="justify-between text-xs"
              size="sm"
              variant="ghost"
              disabled
            >
              {label} <Tag>Planned</Tag>
            </Button>
          ))}
        </div>
      </details>
    </div>
  );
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

function RequestBar({
  operation,
  request,
  pending,
  rerun,
  send,
}: {
  operation: Operation;
  request?: ConnectorRequest;
  pending: boolean;
  rerun: boolean;
  send: () => void;
}) {
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 border-b bg-muted px-4 py-2.5 md:col-span-2">
      <code className="flex min-w-0 items-center gap-3 text-xs">
        <span className="font-semibold text-signal-success">POST</span>
        <span className="truncate">
          {operation === "decisions" ? "/api/gateway/v1/decisions" : "/api/openai/v1/embeddings"}
        </span>
      </code>
      <div className="ml-auto flex items-center gap-2">
        <Copy label="Copy command" text={request && virtualCommand(request)} />
        <Button
          className="rounded-md"
          size="sm"
          disabled={!request || pending}
          onClick={send}
          aria-keyshortcuts="Control+Enter Meta+Enter"
        >
          <PlayIcon />
          {rerun ? "Run again" : "Send"}{" "}
          <Kbd className="ml-1 hidden font-mono sm:inline-flex">{isMac ? "⌘↵" : "Ctrl ↵"}</Kbd>
        </Button>
      </div>
    </div>
  );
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
  const [batch, update] = useState(initialBatch);
  const [raw, setRaw] = useState<string | undefined>(
    () => opened && JSON.stringify(opened.request.body, null, 2),
  );
  const [result, setResult] = useState<ConnectorResult | undefined>(opened?.result);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const gutter = useRef<HTMLPreElement>(null);
  const draft = parseDraft(
    operation,
    raw,
    () => ({
      model,
      ...(operation === "decisions" ? decisionFields(state, rows) : embeddingFields(batch)),
    }),
    models,
  );
  async function send() {
    if (!draft.request || pending) return;
    setPending(true);
    setResult(undefined);
    setError(undefined);
    try {
      setResult(await run(draft.request));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed.");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="grid min-w-0 md:grid-cols-2">
      <RequestBar
        operation={operation}
        request={draft.request}
        pending={pending}
        rerun={!!opened}
        send={send}
      />
      <section
        className="min-w-0"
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
        <div className="flex h-11 items-center justify-between px-4">
          <h2 className="flex items-center gap-2 text-xs font-medium">
            {raw === undefined ? (
              <SlidersHorizontalIcon className="size-3.5" />
            ) : (
              <BracesIcon className="size-3.5" />
            )}
            {raw === undefined ? "Parameters" : "Request body"}
          </h2>
          <Button
            variant="ghost"
            size="xs"
            disabled={raw === undefined && !draft.json}
            onClick={() => setRaw(raw === undefined ? draft.json : undefined)}
          >
            {raw === undefined ? <BracesIcon /> : <SlidersHorizontalIcon />}
            {raw === undefined ? "Edit JSON" : "Use form"}
          </Button>
        </div>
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
              {operation === "decisions" ? (
                <DecisionsEditor {...{ state, setState, rows, setRows }} />
              ) : (
                <EmbeddingsEditor batch={batch} update={update} />
              )}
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
      </section>
      <ResponsePane
        key={pending ? "pending" : "ready"}
        {...{ operation, result, error, pending }}
        request={draft.json}
      />
    </div>
  );
}
