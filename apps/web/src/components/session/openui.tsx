import { Component, createContext, lazy, Suspense, type ReactNode } from "react";
import { inlineBlocks, openUiRepairs } from "chatroom/tools/openui-blocks";
import { Markdown } from "@/components/markdown";

/**
 * One fenced program of a reply. `repairing` means the reply is still open, so the server may yet
 * replace a program that does not render. `version` selects the component library the reply was
 * generated against (1 original, 2 react-ui subset, 3 Intelligent UI); `htmlView` records whether
 * the turn allowed `HtmlView`, so programs using it validate.
 */
export type Program = {
  code: string;
  streaming: boolean;
  repairing: boolean;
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
    const { code, streaming, repairing } = this.props.program;
    return streaming || repairing ? null : <ProgramSource code={code} />;
  }
}

const Renderer = lazy(() => import("./openui-renderer"));

/** Keep the renderer and charts out of sessions that never encounter a program. */
function OpenUi(props: { program: Program }) {
  return (
    <ProgramBoundary program={props.program}>
      <Suspense fallback={null}>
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
 */
export function AssistantText({
  part,
  metadata,
  live,
  messageLive,
}: {
  part: { text: string };
  metadata: unknown;
  live: boolean;
  messageLive: boolean;
}) {
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("openUi" in metadata) ||
    metadata.openUi !== true
  ) {
    return <Markdown isAnimating={live}>{part.text}</Markdown>;
  }
  const rejected =
    "rejectedPrograms" in part && Array.isArray(part.rejectedPrograms)
      ? new Set(part.rejectedPrograms)
      : new Set();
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
        if (repaired === undefined && !messageLive && (rejected.has(block.offset) || !block.closed))
          return <ProgramSource key={block.offset} code={block.code} />;
        return (
          <OpenUi
            key={block.offset}
            program={{
              code: repaired ?? block.code,
              streaming,
              repairing: messageLive && !streaming && repaired === undefined,
              version,
              htmlView,
            }}
          />
        );
      })}
    </div>
  );
}
