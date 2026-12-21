import { useContext, useMemo } from "react";
import { Renderer } from "@openuidev/react-lang";
import { autoClose, createParser } from "@openuidev/lang-core";
import { validateOpenUi } from "chatroom/tools/openui-validation";
import { library } from "./openui-library";
import { richLibrary } from "./openui-rich";
import { useTheme } from "next-themes";
import { ThemeProvider, type Theme } from "@openuidev/react-components/theme";
import "@openuidev/react-ui/layered/styles/index.css";
import "./openui.css";
import { ProgramSource, SendFromUi, type Program } from "./openui";

const parsers = {
  1: createParser(library.toJSONSchema()),
  2: createParser(richLibrary.toJSONSchema()),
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

function renderable(code: string, streaming: boolean, version: Program["version"]) {
  if (code.length > 32768 || code.includes("]]>openui:")) return false;
  const source = streaming ? autoClose(code).text : code;
  if (!validateOpenUi(source, streaming, version).ok) return false;
  const parsed = parsers[version].parse(source);
  return parsed.root && (streaming || !parsed.meta.errors.length);
}

export default function OpenUiRenderer({ program }: { program: Program }) {
  const { code, streaming, version } = program;
  const { resolvedTheme } = useTheme();
  const send = useContext(SendFromUi);
  const valid = useMemo(() => renderable(code, streaming, version), [code, streaming, version]);
  if (!valid) return streaming ? null : <ProgramSource code={code} />;
  return (
    <ThemeProvider
      mode={resolvedTheme === "dark" ? "dark" : "light"}
      lightTheme={theme}
      cssSelector=".radium-openui"
    >
      <fieldset disabled={streaming} className="radium-openui min-w-0 text-sm wrap-anywhere">
        <Renderer
          library={version === 1 ? library : richLibrary}
          response={code}
          isStreaming={streaming}
          publishObservability={false}
          onAction={(event) => {
            const message = event.humanFriendlyMessage;
            if (
              !streaming &&
              event.type === "continue_conversation" &&
              typeof message === "string" &&
              message.trim()
            )
              send?.(message);
          }}
        />
      </fieldset>
    </ThemeProvider>
  );
}
