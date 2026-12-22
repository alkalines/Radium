import { useContext } from "react";
import { defineComponent, type ComponentRenderProps } from "@openuidev/react-lang";
import { library } from "@openuidev/intelligent-ui-library";
import { HtmlViewsAllowed } from "./openui";

const UpstreamImage = library.components.Image.component;
const UpstreamHtmlView = library.components.HtmlView.component;

/**
 * Remote photos load through Radium's image proxy, so the image host never sees the viewer and a
 * URL cannot report who opened the reply. Inline `data:` images stay as they are; anything else
 * becomes the library's empty photo placeholder. The library only accepts absolute URLs.
 */
export function proxiedImageSrc(src: unknown): string | null {
  if (typeof src !== "string") return null;
  const value = src.trim();
  const protocol = URL.parse(value)?.protocol;
  if (protocol === "data:") return value;
  const origin = globalThis.location?.origin;
  if ((protocol !== "http:" && protocol !== "https:") || !origin) return null;
  return `${origin}/api/openui/image?url=${encodeURIComponent(value)}`;
}

const image = defineComponent({
  name: "Image",
  props: library.components.Image.props,
  description: library.components.Image.description,
  component: (rendered: ComponentRenderProps<Record<string, unknown>>) => (
    <UpstreamImage
      {...rendered}
      props={{ ...rendered.props, src: proxiedImageSrc(rendered.props.src) }}
    />
  ),
});

/** Scripts run only while the workspace allows HTML views; otherwise a note takes their place. */
function GatedHtmlView(rendered: ComponentRenderProps<Record<string, unknown>>) {
  if (useContext(HtmlViewsAllowed)) return <UpstreamHtmlView {...rendered} />;
  return (
    <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
      Interactive HTML views are turned off in this workspace.
    </p>
  );
}

const htmlView = defineComponent({
  name: "HtmlView",
  props: library.components.HtmlView.props,
  description: library.components.HtmlView.description,
  component: GatedHtmlView,
});

/** The Intelligent UI library (reply version 3) with Radium's image proxy and HTML view switch. */
export const intelligentLibrary = library.extend({ components: { override: [image, htmlView] } });
