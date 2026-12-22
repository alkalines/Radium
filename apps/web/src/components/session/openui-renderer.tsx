import { useContext, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Renderer, type ActionEvent } from "@openuidev/react-lang";
import { autoClose, createParser } from "@openuidev/lang-core";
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
import { ProgramSource, SendFromUi, type Program } from "./openui";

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

function renderable({ code, streaming, version, htmlView }: Program) {
  if (code.length > 32768 || code.includes("]]>openui:")) return false;
  const source = streaming ? autoClose(code).text : code;
  if (!validateOpenUi(source, { streaming, version, htmlView }).ok) return false;
  const parsed = parsers[version].parse(source);
  return parsed.root && (streaming || !parsed.meta.errors.length);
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
  const { code, streaming, version, htmlView } = program;
  const { resolvedTheme } = useTheme();
  const send = useContext(SendFromUi);
  const [link, setLink] = useState<string | null>(null);
  const valid = useMemo(
    () => renderable({ code, streaming, version, htmlView }),
    [code, streaming, version, htmlView],
  );
  if (!valid) return streaming ? null : <ProgramSource code={code} />;

  const mode = resolvedTheme === "dark" ? "dark" : "light";
  // Links inside a program (Link, inline Markdown) confirm before leaving, like Markdown replies.
  const confirmLink = (event: MouseEvent) => {
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!anchor) return;
    event.preventDefault();
    event.stopPropagation();
    setLink(externalUrl(anchor.getAttribute("href")));
  };
  const content = (
    <fieldset
      disabled={streaming}
      className="radium-openui min-w-0 text-sm wrap-anywhere"
      onClickCapture={confirmLink}
      onAuxClickCapture={confirmLink}
    >
      <Renderer
        library={libraries[version]}
        response={code}
        isStreaming={streaming}
        publishObservability={false}
        onAction={(event) => {
          if (streaming) return;
          if (event.type === "open_url") return setLink(externalUrl(event.params.url));
          const message = event.type === "continue_conversation" && actionMessage(event, version);
          if (message) send?.(message);
        }}
      />
    </fieldset>
  );

  let themed: ReactNode;
  if (version === 3) {
    themed = (
      <IntelligentThemeProvider mode={mode} lightTheme={{ intelligentFont: "var(--font-sans)" }}>
        {content}
      </IntelligentThemeProvider>
    );
  } else {
    themed = (
      <ThemeProvider mode={mode} lightTheme={theme} cssSelector=".radium-openui">
        {content}
      </ThemeProvider>
    );
  }
  return (
    <>
      {themed}
      <ExternalLinkDialog url={link} onClose={() => setLink(null)} />
    </>
  );
}
