import {
  Component,
  createContext,
  lazy,
  Suspense,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import type { UIMessage } from "ai";
import { inlineBlocks, openUiRepairs } from "chatroom/tools/openui-blocks";
import { AgentStatus } from "@/components/agentic/agent-status";
import { Markdown } from "@/components/markdown";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * One fenced program of a reply. `repairing` means the server may yet replace a program that does
 * not render, and `replyWritten` that nothing else of the reply is being written meanwhile.
 * `version` selects the component library the reply was generated against (1 original, 2 react-ui
 * subset, 3 Intelligent UI); `htmlView` records whether the turn allowed `HtmlView`, so programs
 * using it validate.
 */
export type Program = {
  code: string;
  streaming: boolean;
  repairing: boolean;
  replyWritten: boolean;
  version: 1 | 2 | 3;
  htmlView: boolean;
};

export const SendFromUi = createContext<((message: string) => void) | undefined>(undefined);

/** The workspace's current HTML view switch; off hides scripts even in replies that used them. */
export const HtmlViewsAllowed = createContext(false);

export function ProgramSource({ code }: { code: string }) {
  return (
    <figure className="min-w-0 text-xs text-muted-foreground">
      <figcaption>OpenUI source</figcaption>
      <pre className="overflow-x-auto rounded-md bg-card p-3 font-mono">
        <code>{code}</code>
      </pre>
    </figure>
  );
}

/** Says that a program is being repaired, and whether the assistant is otherwise done. */
export function RepairStatus({ replyWritten }: { replyWritten: boolean }) {
  return (
    <p role="status" className="flex min-w-0">
      <AgentStatus
        state="executing"
        label={replyWritten ? "Reply written. Fixing this view…" : "Fixing this view…"}
      />
    </p>
  );
}

/** Holds the place of a program that has nothing to show yet. */
export function ProgramSkeleton() {
  return (
    <Skeleton role="status" aria-label="Loading view" className="h-24 w-full bg-foreground/10" />
  );
}

type BoundaryState = { failed: boolean; code?: string; streaming?: boolean };

class ProgramBoundary extends Component<{ children: ReactNode; program: Program }, BoundaryState> {
  state: BoundaryState = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  // A preview that crashed on a partial program gets another try with the next one.
  static getDerivedStateFromProps(
    { program: { code, streaming } }: { program: Program },
    state: BoundaryState,
  ) {
    if (state.code === code && state.streaming === streaming) return null;
    return { failed: false, code, streaming };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const { code, streaming, repairing, replyWritten } = this.props.program;
    if (repairing) return <RepairStatus replyWritten={replyWritten} />;
    return streaming ? <ProgramSkeleton /> : <ProgramSource code={code} />;
  }
}

let loadedRenderer: ComponentType<{ program: Program }> | undefined;

async function importRenderer() {
  // Lazy on purpose: keeps the renderer and charts out of sessions that never encounter a program.
  // oxlint-disable-next-line code-quality/prefer-static-imports
  const module = await import("./openui-renderer");
  loadedRenderer = module.default;
  return module;
}

const LazyRenderer = lazy(importRenderer);

function isRichUi(metadata: unknown): metadata is { openUi: true } {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    "openUi" in metadata &&
    metadata.openUi === true
  );
}

/**
 * Loads the renderer when `messages` hold programs. History shown after this resolves draws its
 * programs together with the text around them. A failed download resolves too: the programs then
 * load it themselves and show their source if that fails.
 */
export async function prepareOpenUi(messages: UIMessage[]) {
  const hasProgram = messages.some(
    ({ metadata, parts }) =>
      isRichUi(metadata) &&
      parts.some((part) => part.type === "text" && part.text.includes("```openui")),
  );
  if (!hasProgram) return;
  try {
    await importRenderer();
  } catch {
    console.warn("[openui] renderer download failed");
  }
}

function OpenUi(props: { program: Program }) {
  // Chosen once per program: `lazy` shows its fallback on first use even when the module is
  // loaded, and changing the component later would remount the program.
  const [Renderer] = useState(() => loadedRenderer ?? LazyRenderer);
  return (
    <ProgramBoundary program={props.program}>
      <Suspense fallback={<ProgramSkeleton />}>
        <Renderer {...props} />
      </Suspense>
    </ProgramBoundary>
  );
}

/**
 * Hides a program fence that is still being typed at the end of a live text. Markdown would draw
 * its first characters as a code block and drop it once the program starts.
 */
function withoutOpeningFence(text: string) {
  const opening = /(?:^|\n) {0,3}(`[`a-z-]*)$/.exec(text);
  return opening && "```openui-lang".startsWith(opening[1]!) ? text.slice(0, opening.index) : text;
}

/**
 * One text part of an assistant message: Markdown, with programs in place of their fences when the
 * reply was generated as Rich UI. `live` marks the part being written, `messageLive` the reply it
 * belongs to: the server repairs a program that does not render before the reply ends.
 * `replyWritten` marks a live reply whose last part is this finished text.
 */
export function AssistantText({
  part,
  metadata,
  live,
  messageLive,
  replyWritten,
}: {
  part: { text: string };
  metadata: unknown;
  live: boolean;
  messageLive: boolean;
  replyWritten: boolean;
}) {
  if (!isRichUi(metadata)) return <Markdown isAnimating={live}>{part.text}</Markdown>;
  const repairs = new Map(openUiRepairs(metadata).map(({ source, code }) => [source, code]));
  const blocks = inlineBlocks(part.text);
  const stored = "openUiVersion" in metadata ? metadata.openUiVersion : undefined;
  const version = stored === 2 || stored === 3 ? stored : 1;
  const htmlView = "openUiHtmlView" in metadata && metadata.openUiHtmlView === true;
  return (
    <div className="grid min-w-0 gap-3">
      {blocks.map((block, index) => {
        const isLast = index === blocks.length - 1;
        if (block.kind === "markdown") {
          const text = live && isLast ? withoutOpeningFence(block.text) : block.text;
          return text.trim() ? (
            <Markdown key={block.offset} isAnimating={live && isLast}>
              {text}
            </Markdown>
          ) : null;
        }
        const streaming = live && !block.closed;
        const repaired = streaming ? undefined : repairs.get(block.code);
        // Saved programs are checked again with the library they were written for, so one refused
        // by an earlier version of the checks recovers.
        if (repaired === undefined && !messageLive && !block.closed)
          return <ProgramSource key={block.offset} code={block.code} />;
        return (
          <OpenUi
            key={block.offset}
            program={{
              code: repaired ?? block.code,
              streaming,
              // An empty program has nothing to repair.
              repairing:
                messageLive && !streaming && repaired === undefined && block.code.trim() !== "",
              replyWritten,
              version,
              htmlView,
            }}
          />
        );
      })}
    </div>
  );
}
