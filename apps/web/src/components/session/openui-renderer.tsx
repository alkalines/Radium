import { useContext, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Renderer, type ActionEvent } from "@openuidev/react-lang";
import { autoClose, createParser, split, tokenize } from "@openuidev/lang-core";
import { ThemeProvider as IntelligentThemeProvider } from "@openuidev/intelligent-ui-library";
import { validateOpenUi } from "chatroom/tools/openui-validation";
import { library } from "./openui-library";
import { richLibrary } from "./openui-rich";
import { intelligentLibrary } from "./openui-intelligent";
import { useTheme } from "next-themes";
import { ThemeProvider, type Theme } from "@openuidev/react-components/theme";
import { ExternalLinkDialog, externalUrl } from "@/components/external-link-dialog";
import "@openuidev/react-ui/layered/styles/index.css";
import "./openui.css";
import { ProgramSkeleton, ProgramSource, RepairStatus, SendFromUi, type Program } from "./openui";

const libraries = { 1: library, 2: richLibrary, 3: intelligentLibrary };

const parsers = {
  1: createParser(library.toJSONSchema()),
  2: createParser(richLibrary.toJSONSchema()),
  3: createParser(intelligentLibrary.toJSONSchema()),
};

const theme: Theme = {
  background: "var(--background)",
  foreground: "var(--card)",
  popoverBackground: "var(--popover)",
  borderDefault: "var(--border)",
  textNeutralPrimary: "var(--foreground)",
  textNeutralSecondary: "var(--muted-foreground)",
  textNeutralTertiary: "var(--muted-foreground)",
  interactiveAccentDefault: "var(--primary)",
  fontBody: "var(--font-sans)",
  fontHeading: "var(--font-sans)",
  fontLabel: "var(--font-sans)",
  fontNumbers: "var(--font-sans)",
  shadowS: "none",
  shadowM: "none",
  shadowL: "none",
};

/**
 * The statements of a live program that are ready to show. Arguments arrive one at a time, and a
 * half-written call can lay out differently from the finished one (a grid before its column
 * count), so the statement being written waits until it is complete. A program that is one long
 * `root` still grows as it is written.
 */
function settledStatements(code: string) {
  const statements = split(tokenize(code));
  const last = statements.at(-1);
  if (!last || !statements.some(({ id }) => id === "root") || last.id === "root") return code;
  const complete = /(?:[)\]}]\s*|\n)$/.test(code) && !autoClose(code).wasIncomplete;
  return complete ? code : code.slice(0, last.start);
}

/** What the library can render of a program now, or `null` when it cannot be shown. */
function renderableSource({
  code,
  streaming,
  version,
  htmlView,
}: Pick<Program, "code" | "streaming" | "version" | "htmlView">) {
  if (code.length > 32768 || code.includes("]]>openui:")) return null;
  const source = streaming ? settledStatements(code) : code;
  const closed = streaming ? autoClose(source).text : source;
  if (!validateOpenUi(closed, { streaming, version, htmlView }).ok) return null;
  const { root, meta } = parsers[version].parse(closed);
  return root && (streaming || !meta.errors.length) ? source : null;
}

/**
 * The visible user turn an action sends. Intelligent UI forms do not repeat their values in the
 * message, so version 3 appends the form's values and the action's context as JSON the user sees
 * in their own message; nothing travels hidden.
 */
export function actionMessage(event: ActionEvent, version: Program["version"]) {
  const message = event.humanFriendlyMessage.trim();
  if (!message || version !== 3) return message || undefined;
  const details: Record<string, unknown> = {};
  if (event.formName && event.formState) Object.assign(details, event.formState);
  if (event.params.context !== undefined) details.context = event.params.context;
  if (!Object.keys(details).length) return message;
  // Controls store `{ value, componentType }`; only the value means anything to the assistant.
  const json = JSON.stringify(
    details,
    (_key, value: unknown) =>
      value && typeof value === "object" && "componentType" in value && "value" in value
        ? value.value
        : value,
    2,
  );
  return json.length > 8192 ? message : `${message}\n\n\`\`\`json\n${json}\n\`\`\``;
}

export default function OpenUiRenderer({ program }: { program: Program }) {
  const { code, streaming, repairing, replyWritten, version, htmlView } = program;
  const send = useContext(SendFromUi);
  const source = useMemo(
    () => renderableSource({ code, streaming, version, htmlView }),
    [code, streaming, version, htmlView],
  );
  // The last preview that rendered stays while the current text does not: clearing it would
  // collapse the reply and move the reader's scroll position.
  const [preview, setPreview] = useState<string | null>(null);
  if (source !== null && preview !== source) setPreview(source);
  const final = source !== null && !streaming;
  const shown = source ?? (streaming || repairing ? preview : null);
  if (shown === null) {
    if (streaming) return <ProgramSkeleton />;
    if (repairing) return <RepairStatus replyWritten={replyWritten} />;
    return <ProgramSource code={code} />;
  }

  return (
    <div className="min-w-0">
      <ProgramFrame version={version} disabled={!final}>
        {(openLink) => (
          <Renderer
            library={libraries[version]}
            response={shown}
            isStreaming={!final}
            publishObservability={false}
            onAction={(event) => {
              if (!final) return;
              if (event.type === "open_url") return openLink(event.params.url);
              const message =
                event.type === "continue_conversation" && actionMessage(event, version);
              if (message) send?.(message);
            }}
          />
        )}
      </ProgramFrame>
      {repairing && !final ? (
        <div className="mt-2">
          <RepairStatus replyWritten={replyWritten} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The app's theme around a rendered program. Links inside it (Link, inline Markdown, an action's
 * `openLink`) confirm before leaving, like links in Markdown replies.
 */
export function ProgramFrame({
  version,
  disabled = false,
  children,
}: {
  version: Program["version"];
  disabled?: boolean;
  children: (openLink: (url: unknown) => void) => ReactNode;
}) {
  const { resolvedTheme } = useTheme();
  const [link, setLink] = useState<string | null>(null);
  const mode = resolvedTheme === "dark" ? "dark" : "light";
  const confirmLink = (event: MouseEvent) => {
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!anchor) return;
    event.preventDefault();
    event.stopPropagation();
    setLink(externalUrl(anchor.getAttribute("href")));
  };
  const content = (
    <fieldset
      disabled={disabled}
      className="radium-openui min-w-0 text-sm wrap-anywhere"
      onClickCapture={confirmLink}
      onAuxClickCapture={confirmLink}
    >
      {children((url) => setLink(externalUrl(url)))}
    </fieldset>
  );
  return (
    <>
      {version === 3 ? (
        <IntelligentThemeProvider mode={mode} lightTheme={{ intelligentFont: "var(--font-sans)" }}>
          {content}
        </IntelligentThemeProvider>
      ) : (
        <ThemeProvider mode={mode} lightTheme={theme} cssSelector=".radium-openui">
          {content}
        </ThemeProvider>
      )}
      <ExternalLinkDialog url={link} onClose={() => setLink(null)} />
    </>
  );
}
