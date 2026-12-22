import { Component, createContext, lazy, Suspense, type ReactNode } from "react";
import { inlineBlocks } from "chatroom/tools/openui-blocks";
import { Markdown } from "@/components/markdown";

/**
 * One fenced program of a reply. `version` selects the component library the reply was generated
 * against (1 original, 2 react-ui subset, 3 Intelligent UI); `htmlView` records whether the turn
 * allowed `HtmlView`, so programs using it validate.
 */
export type Program = { code: string; streaming: boolean; version: 1 | 2 | 3; htmlView: boolean };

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

class ProgramBoundary extends Component<
  { children: ReactNode; program: Program },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return this.props.program.streaming ? null : <ProgramSource code={this.props.program.code} />;
  }
}

const Renderer = lazy(() => import("./openui-renderer"));

/** Keep the renderer and charts out of sessions that never encounter a program. */
function OpenUi(props: { program: Program }) {
  return (
    <ProgramBoundary key={props.program.streaming ? "live" : "stored"} program={props.program}>
      <Suspense fallback={null}>
        <Renderer {...props} />
      </Suspense>
    </ProgramBoundary>
  );
}

export function AssistantText({
  part,
  metadata,
  live,
}: {
  part: { text: string };
  metadata: unknown;
  live: boolean;
}) {
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("openUi" in metadata) ||
    metadata.openUi !== true ||
    !part.text.includes("```openui")
  ) {
    return <Markdown isAnimating={live}>{part.text}</Markdown>;
  }
  const rejected =
    "rejectedPrograms" in part && Array.isArray(part.rejectedPrograms)
      ? new Set(part.rejectedPrograms)
      : new Set();
  const blocks = inlineBlocks(part.text);
  const stored = "openUiVersion" in metadata ? metadata.openUiVersion : undefined;
  const version = stored === 2 || stored === 3 ? stored : 1;
  const htmlView = "openUiHtmlView" in metadata && metadata.openUiHtmlView === true;
  return (
    <div className="grid min-w-0 gap-3">
      {blocks.map((block, index) => {
        if (block.kind === "markdown")
          return block.text.trim() ? (
            <Markdown key={block.offset} isAnimating={live && index === blocks.length - 1}>
              {block.text}
            </Markdown>
          ) : null;
        if (rejected.has(block.offset) || (!block.closed && !live))
          return <ProgramSource key={block.offset} code={block.code} />;
        return (
          <OpenUi
            key={block.offset}
            program={{ code: block.code, streaming: !block.closed, version, htmlView }}
          />
        );
      })}
    </div>
  );
}
